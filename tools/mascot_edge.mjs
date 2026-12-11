// The cream edge round the mascot (and the mouse) on navy grounds. Their outline is navy #1a2039,
// the colour of the site, the store tiles and the promo video, so on those grounds the outline
// vanishes and the figure falls apart into pink parts. The edge is a rounded dilation of the
// figure's alpha (a blur, then a hard threshold), filled with cream and drawn under the figure.
// Light and pink grounds need no edge: the navy outline shows there.
export const EDGE_COLOUR = '#f6eee3';
export const EDGE_WIDTH = 0.26; // in mascot body units

// Browser code (a string to inline in a page): edge(target, width) gives an SVG element the edge,
// `width` wide in the element's own user units. For a mascot pass the root group that
// createMascot() or drawFace() adds (its units are body units), e.g. edge(svg.lastElementChild).
export const edgeScript = `
function edge(target, width = ${EDGE_WIDTH}, colour = '${EDGE_COLOUR}') {
  const NS = 'http://www.w3.org/2000/svg';
  const id = 'edge-' + String(width).replace('.', '_') + '-' + colour.slice(1);
  if (!document.getElementById(id)) {
    // the filters live in their own empty SVG on the body: inside a layer with display: none
    // Chrome computes no flood-color, and the edge of every mascot that uses it turns black
    let defs = document.getElementById('edge-defs');
    if (!defs) {
      const holder = document.createElementNS(NS, 'svg');
      holder.setAttribute('width', 0); holder.setAttribute('height', 0); holder.setAttribute('aria-hidden', 'true');
      holder.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
      defs = holder.appendChild(document.createElementNS(NS, 'defs')); defs.id = 'edge-defs';
      document.body.appendChild(holder);
    }
    // alpha >= 0.1 after the blur: the edge ends 1.28 sigma out from a straight outline
    defs.insertAdjacentHTML('beforeend', '<filter id="' + id + '" x="-25%" y="-25%" width="150%" height="150%" color-interpolation-filters="sRGB">'
      + '<feGaussianBlur in="SourceAlpha" stdDeviation="' + (width / 1.28).toFixed(4) + '" result="blur"/>'
      + '<feComponentTransfer in="blur" result="mask"><feFuncA type="linear" slope="20" intercept="-2"/></feComponentTransfer>'
      + '<feFlood flood-color="' + colour + '"/><feComposite operator="in" in2="mask" result="edge"/>'
      + '<feMerge><feMergeNode in="edge"/><feMergeNode in="SourceGraphic"/></feMerge></filter>');
  }
  target.setAttribute('filter', 'url(#' + id + ')');
  return target;
}
`;
