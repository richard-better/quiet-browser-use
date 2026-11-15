# WebJudge, as published

`webjudge_online_mind2web.py` and `utils.py` are copied unchanged from
[OSU-NLP-Group/Online-Mind2Web](https://github.com/OSU-NLP-Group/Online-Mind2Web) at commit
`1a8db93168d5d7870402b7f453160e1c557153c8` (2026-11-04), `src/methods/` and `src/`, under the
MIT licence in `LICENSE`. They are WebJudge, the dataset's published automatic judge.

`evals/src/online-mind2web/webjudge.ts` reads its prompts from `webjudge_online_mind2web.py` at
run time, and `webjudge.test.ts` runs these files, with their model and image library stubbed, to
check that the port sends the same messages and reads replies the same way.
