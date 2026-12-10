"""A tensor bundle the browser reads with one fetch: a JSON header, then aligned raw arrays.

Layout: 8-byte magic "DXTBNDL1", uint32 header length, JSON header (UTF-8), zero padding to a
multiple of 64, then each array at the offset the header names (64-byte aligned).
"""

import json
import struct
from pathlib import Path

import numpy as np

MAGIC = b"DXTBNDL1"
ALIGN = 64
DTYPES = {
    np.dtype(np.float32): "f32",
    np.dtype(np.float16): "f16",
    np.dtype(np.int32): "i32",
    np.dtype(np.uint32): "u32",
    np.dtype(np.uint8): "u8",
    np.dtype(np.int8): "i8",
    np.dtype(np.uint16): "u16",
}


def _align(value: int) -> int:
    return (value + ALIGN - 1) // ALIGN * ALIGN


def write_bundle(path: Path, arrays: dict[str, np.ndarray], meta: dict | None = None) -> int:
    entries = {}
    offset = 0
    prepared = {}
    for name, array in arrays.items():
        array = np.ascontiguousarray(array)
        if array.dtype == np.float64:
            array = array.astype(np.float32)
        if array.dtype == np.int64:
            array = array.astype(np.int32)
        if array.dtype == np.bool_:
            array = array.astype(np.uint8)
        if array.dtype not in DTYPES:
            raise TypeError(f"{name}: unsupported dtype {array.dtype}")
        entries[name] = {"dtype": DTYPES[array.dtype], "shape": list(array.shape), "offset": offset, "nbytes": array.nbytes}
        prepared[name] = array
        offset = _align(offset + array.nbytes)
    header = json.dumps({"tensors": entries, "meta": meta or {}}).encode()
    start = _align(len(MAGIC) + 4 + len(header))
    with open(path, "wb") as f:
        f.write(MAGIC)
        f.write(struct.pack("<I", len(header)))
        f.write(header)
        f.write(b"\0" * (start - len(MAGIC) - 4 - len(header)))
        for name, array in prepared.items():
            f.seek(start + entries[name]["offset"])
            f.write(array.tobytes())
        f.truncate(start + offset)
    return start + offset


def read_bundle(path: Path) -> tuple[dict[str, np.ndarray], dict]:
    data = Path(path).read_bytes()
    if data[:8] != MAGIC:
        raise ValueError(f"{path} is not a tensor bundle")
    (length,) = struct.unpack("<I", data[8:12])
    header = json.loads(data[12 : 12 + length])
    start = _align(12 + length)
    names = {v: k for k, v in DTYPES.items()}
    out = {}
    for name, entry in header["tensors"].items():
        raw = data[start + entry["offset"] : start + entry["offset"] + entry["nbytes"]]
        out[name] = np.frombuffer(raw, dtype=names[entry["dtype"]]).reshape(entry["shape"])
    return out, header["meta"]
