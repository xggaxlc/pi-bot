Deliver **one** file from your workspace into the conversation you are running in (the user dm, or a task / scheduled-run worker conversation) so the user can actually see it. Images are shown inline with a lightbox; every other allowed type becomes a download card. The file is copied to the bot’s uploads directory and a display-only entry is written — the bytes do **not** go into the model context, and you do not get the file’s content back.

path: relative to your working directory, or an absolute path inside it. Symlinks, directories, empty files, secrets (.env/.pem/.key/…), executables and scripts are refused, and the content has to match the extension. Limits: images 15MB, text 8MB, pdf/zip 30MB; at most 8 files and 40MB per round.

caption: optional short line shown above the file (max 500 chars).

Only say “上图 / 附件 / 截图见上” after this tool returned success — a delivery that failed wrote nothing and the user would be looking at an empty chat.
