# Delivery standard

`README.md` is the whole guide. Read it before changing how any project deploys.

- To work on a project: find its configs repo, run `npx --yes github:Yis-company/delivery-standard#v1 check` there, and follow the playbook the README picks for it.
- `check` and `init` only read and write files in the folder you run them in. Merging, sealing secrets and adding the parent file change a live system: do those only when asked.
- Never hand-edit an image line that Kargo owns.
- To change this repo: keep `README.md`, `templates/` and `src/check.js` saying the same thing, and run `npm test`.
