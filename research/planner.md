# Choosing the planner model

December 2026. The planner turns a goal into actions: it reads the controls of the page as a list and picks the next one, and Dexter-1 moves the mouse. This report says which small models we compared for that role, how, and why the extension uses T-Decision-1-2B. The runtime of the planner is described in [README.md](README.md#planner-model-on-the-same-runtime).

## Result

**[T-Decision-1-2B](https://huggingface.co/t-tech/T-Decision-1-2B)** (T-Tech, Apache 2.0) replaces d3.1-nano. It has the same size and speed, picks the right step more often, also for Russian goals, and asks the person half as often.

On our 280 recorded decisions it is the best model of at most 2B parameters, with both languages counted: 248 right answers, against 241 for Saif 2B, the leader of the public index at this size, and 236 for d3.1-nano. On live pages it finished 24 of 46 tasks without a question to the person; d3.1-nano finished 10 of 45.

A smaller planner is within reach. Saif 0.8B (353 MB instead of 892 MB, half of the GPU memory) passes as many live tasks when a person helps, but asks almost twice as often and finishes only 11 of 46 alone.

## What the role needs

- It runs in the browser on WebGPU next to Dexter-1, so about 1 GB of GPU memory and about a second per decision.
- It picks from up to 120 controls, in English and Russian, and says how sure it is. The probability decides whether the person is asked.
- It tells whether a part of the goal is done.
- Its licence allows us to publish converted weights.

## Where we looked

- Leaderboards: the [Jev Decision Index 0.4.1](https://multimodalart-jev-decision-index.static.hf.space) (407 models, 204 of them with at most 5.6B parameters, data of 21 December), the Russian and English T Decision Index in the [T-Decision-1 card](https://huggingface.co/t-tech/T-Decision-1-2B), and [AS1Bench](https://arxiv.org/abs/2612.22634).
- Hugging Face: model search, new releases, model cards and posts. arXiv: decision models and web agents of 2B to 4B.
- Reddit (r/LocalLLaMA, r/LocalLLM), Habr and X. People report speed, games and home automation with these models. We found almost no reports about planning in a browser, so the choice rests on our own tests.

### Kinds of models

| Kind | Examples | Why it fits or not |
|---|---|---|
| Decision models on Qwen3.5: one pass, a probability for each option, no text | T-Decision-1, Saif, Sage-Decision-1.5, Cerno, PKU-KCL-Meteor, d3.1-nano | Fit. They share the decoder that our runtime already has |
| Decision models trained on browser steps | [OpenJev-4B](https://huggingface.co/alanhuangya/OpenJev-4B), [myjev-decision-4b](https://huggingface.co/Mlchemist/myjev-decision-4b), [kev-0.6b-browser-use](https://huggingface.co/arbazsiddiqui/kev-0.6b-browser-use), [qwen3.5-4b-decision-mind2web](https://huggingface.co/saivamshiatukuri/qwen3.5-4b-decision-mind2web) | Trained on English pages with their own page format. Most have 4B |
| Agents that look at the screenshot | [MolmoWeb2](https://huggingface.co/allenai) 2B and 4B, Fara1.5-4B, Holo | They click by coordinates, which is the job of Dexter-1, and they write text token by token |
| General language models of 1B to 4B | Qwen3.5, LFM3, MiniCPM5, Nanbeige4.3 | On AS1Bench a decision model of 4B gets 65.9% and its base Qwen3.5-4B gets 58.4%. In our earlier live test Qwen3.5-2B did 7 of 12 tasks and LFM3-1.7B did 1 of 12 |

### Candidates in the test

The limit is 2B parameters: a smaller model is better as long as the decisions stay right. A 4B model needs about 2 GB of GPU memory for the weights and about twice the time for a decision. LP-Decision-2B and Starlord-2B do not allow commercial use, and Starlord no changes. GLiDE and VLX-Decide have their own licences, and they are not above Saif in the index.

| Model | Parameters | Licence | Index 0.4.1 |
|---|---|---|---|
| T-Decision-1-2B | 2.2B | Apache 2.0 | not listed; 61.2 Russian and 72.3 English on its own index, the best of the 2B models there |
| Saif 2B r3 | 1.9B | Apache 2.0 (a merge of five models) | 47.7, the best below 2.8B |
| Cerno 2B v1.0 | 1.9B | Apache 2.0 | 46.3 |
| PKU-KCL-Meteor-v1.5-2B | 2.2B | CC BY-NC, so only for reference | 47.2 |
| d3.1-nano | 2.2B | Apache 2.0 | 43.1 |
| Sage-Decision-1.5-2B | 1.9B | Apache 2.0 | not listed |
| T-Decision-1-0.8B | 0.85B | Apache 2.0 | not listed |
| Saif 0.8B r3 | 0.75B | Apache 2.0 | 34.7 |
| Sage-Decision-1.5-0.8B | 0.75B | Apache 2.0 | not listed |

## How we compared

`bench/planner/decision_models.py` runs every candidate with the prompt, the attention and the readout that its repository ships. For d3.1-nano it gives the choices of the original runtime on 12 of 12 requests.

1. **Our own decisions.** `bench/planner/record.mjs` walks the live tasks by their known right steps and records what the planner would be asked, with the right answers: 157 questions with English and some Russian goals, 123 with Russian goals on mostly English pages. We read every question that a model missed and corrected the right answers where the walk was wrong or not the only right way.
2. **Mind2Web steps.** 200 steps of [myjev-browser-decisions](https://huggingface.co/datasets/Mlchemist/myjev-browser-decisions) in the words of our planner. This set is English only and strict: one recorded step is right, though another may do.
3. **Runs.** Scenarios with the planner alone, and live tasks with the built extension, both models at once on the same sites.

## Results

### Decisions

Original weights, right answers. "Action" is the choice of the next step, "end" the choice of "nothing more to do", "parts" the yes/no question whether a part of the goal is done. Mind2Web has 200 steps; we ran it for four models.

| Model | English set: action / end / parts | All of 157 | Russian goals: action / end / parts | All of 123 | Sum of 280 | Mind2Web |
|---|---|---|---|---|---|---|
| **T-Decision-1-2B** | 60 of 67 / 17 of 23 / 66 of 67 | **143** | 45 of 49 / 10 of 19 / 50 of 55 | **105** | **248** | **52.0%** |
| PKU-KCL-Meteor-v1.5-2B (non-commercial) | 59 / 20 / 64 | 143 | 41 / 12 / 49 | 102 | 245 | |
| Saif 2B r3 | 59 / 18 / 65 | 142 | 42 / 8 / 49 | 99 | 241 | 51.5% |
| Cerno 2B v1.0 | 57 / 18 / 64 | 139 | 40 / 14 / 47 | 101 | 240 | |
| d3.1-nano | 56 / 16 / 63 | 135 | 40 / 10 / 51 | 101 | 236 | 42.0% |
| Saif 0.8B r3 | 60 / 14 / 58 | 132 | 41 / 13 / 46 | 100 | 232 | |
| Sage-Decision-1.5-2B | 56 / 16 / 63 | 135 | 40 / 7 / 49 | 96 | 231 | |
| T-Decision-1-0.8B | 60 / 7 / 60 | 127 | 43 / 5 / 50 | 98 | 225 | 46.5% |
| Sage-Decision-1.5-0.8B | 61 / 10 / 58 | 129 | 39 / 9 / 43 | 91 | 220 | |

The first three models are close: with 280 questions a difference of 3 to 7 answers can be chance. The licence, the Russian training data and the live runs decided between them. Saif is a merge, and the text of its engine names two members that its NOTICE does not list: Meteor, which is non-commercial, and GLiDE, which has a licence of its own.

The planner does not rely on the "end" choice alone: it asks about each part of the goal, where T-Decision is right in 116 of 122 cases. Three other wordings of that question gave 113 to 115.

### Live tasks

The built extension with 4-bit models, two of them on the same sites at the same time. A simulated person answers when the planner asks. The first series compares T-Decision with the previous planner, the second one with the best 0.8B model.

| | T-Decision-1-2B | d3.1-nano | | T-Decision-1-2B | Saif 0.8B |
|---|---|---|---|---|---|
| English and mixed tasks passed | 23 of 28 | 21 of 27 | | 23 of 28 | 23 of 28 |
| Russian goals passed | 13 of 18 | 13 of 18 | | 12 of 18 | 14 of 18 |
| **Passed without any question** | **24 of 46** | **10 of 45** | | **24 of 46** | **11 of 46** |
| Questions to the person | 34 | 65 | | 31 | 57 |
| Said "reached" when it was not | 3 | 4 | | 3 | 4 |
| Weights file | 892 MB | 892 MB | | 892 MB | 353 MB |
| GPU memory | 1008 MB | 1038 MB | | 1008 MB | 530 MB |
| One request, median / longest | 152 / 1034 ms | | | 152 / 1034 ms | 100 / 793 ms |

"Passed" depends on how much the person helps, so the runs without a question say more about the planner. In the first series some pages still held a cart or a list from an earlier run; `live.mjs` now clears the data of the site first. The rules around the model changed after both series (see [README.md](README.md#goals-in-the-extension)). The next section has the results with the rules of 0.3.0.

Runs whose page did not load are not counted.

### The rules of 0.3.0 on the known tasks

`bench/planner/drive.mjs all` runs the goal loop with T-Decision alone on the live pages, and Playwright clicks in the place of Dexter-1. On 24 December 2026, with nearly the final rules:

| | Passed | Without a question | Page did not load |
|---|---|---|---|
| English and mixed tasks | 44 of 53 | 26 | 2 |
| Russian goals | 19 of 20 | 10 | 0 |

These numbers flatter the planner: we wrote the rules while we watched these tasks. The sites with a check for robots (npm, PyPI, Cambridge Dictionary) count as failed.

### Goals that the rules had not seen

To measure without that help, agents that knew neither the code nor the rules wrote 36 goals for sites of their own choice: 12 in English, 12 in Russian and 12 for web apps, with the controls that lead to the goal and what the page must show at the end. We ran them once, on 24 December, with the built extension, both models and a simulated person. One page did not load.

| | Passed | Without a question |
|---|---|---|
| English sites | 6 of 12 | 2 |
| Russian sites | 7 of 12 | 3 |
| Web apps | 6 of 11 | 4 |
| **All** | **19 of 35** | **9** |

Dexter-1 hit the chosen control in 112 of 113 clicks, so the failures are choices of the planner or gaps of the page reader:

- The text to type was not in quotes and not after "search for": an order number, "по слову Safari". A rule for named numbers and words came after this run.
- Controls without words: cups drawn as pictures, boxes without labels, languages shown as flags.
- 7 runs ended as reached although the page did not show the result. "The shortest books first, 48 on a page" stopped after the first half.
- A picker of the page's own for dates, and arithmetic ("7 times 8" on a calculator).

### What still fails

- Goals that need knowledge about the site, or several steps that the goal does not name.

- The model does not always see that its last action finished the goal, so it asks or goes on. MDN opens the first result of a search by itself, and the planner then looks for a result to open.
- With a Russian goal on an English page it is less sure than with an English one.

## What could come next

Training on browser steps. None of the models in the test was made for them, and OpenJev-4B, which was, reports 78.8% on its own Mind2Web test. The 0.8B models already pick the next action as well as the 2B ones and mostly fail to see that a goal is reached, so training could make a planner of about 350 MB possible. Open data exists: Mind2Web (CC BY 4.0) and our own recorder, `bench/planner/record.mjs`.

