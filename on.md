# Turn on Scratch

Goal: the project has a record saying Scratch is on, and nothing else changes.

Scratch is a drawing board inside Araniko. It doesn't add files, skills or agent notes to the project.

1. Write `.araniko/plugins/scratch.md` with these lines:

   ```
   Scratch adds nothing to this project.
   Sketches sent from Scratch are saved as pictures in .araniko/attachments/, next to the brief they came with.
   ```

2. Don't touch any other file.

Done when `.araniko/plugins/scratch.md` exists and nothing else in the project has changed.
