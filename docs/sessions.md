[Documentation](README.md) · [Troubleshooting](troubleshooting.md) · [Client integration](architecture.md)

# Saved conversations

Run these commands in the same Harness home as your ACP provider. Each prints JSON to standard output. The examples use `ID` for the session ID and `CURSOR` for a value returned by the previous command.

## Browse saved turns

```sh
deepseek-harness-acp --sessions
deepseek-harness-acp --sessions CURSOR
deepseek-harness-acp --history ID 10
deepseek-harness-acp --history ID 10 CURSOR
```

The session list returns up to 50 saved entries per page. History returns the most recent 20 user turns by default and accepts limits from 1 to 100. Each page is ordered from oldest to newest. To go further back, pass its `nextCursor` to the same command. The last page omits that field. History shows the conversation with any recorded stop reasons. A missing image or an image beyond the replay allowance appears as a text placeholder.

## Move a copy to another workspace

Finish the turn and close the source session first so the copy includes the last answer. Choose a new file name. Open the destination workspace and select its Harness home before importing.

```sh
deepseek-harness-acp --export-session ID conversation.json
deepseek-harness-acp --import-session conversation.json --cwd .
```

The import returns a fresh `sessionId` you can resume in the destination. It keeps the title, direct prompts, supported attachments, assistant text and recorded turn outcomes. The text of a transcribed recording travels with the conversation. The audio stays behind. Links retain their original URIs and the adapter does not fetch them.

An archive contains **private plain text and image data**. Messages and links can contain secrets. Review the file before sharing it and import only conversations you trust. Previous messages become context for future prompts. The adapter excludes tool execution records, reasoning, system prompts, credentials from provider settings, permission grants, extra workspace folders, model settings and teamwork state. It does not rerun old commands. Importing the same file twice creates two independent sessions.

The JSON file limit is 128 MiB. A missing or damaged image prevents a complete export. An existing destination file is never overwritten. An archive moves the dialogue only. Preserve the original Harness home if you need the full native log and attachment store.

## Back up and repair the index

```sh
deepseek-harness-acp --doctor --json
deepseek-harness-acp --backup-index snapshot.sqlite
deepseek-harness-acp --repair-index before-repair.sqlite
deepseek-harness-acp --doctor --json
```

Use `--backup-index` for a standalone SQLite snapshot. For malformed metadata, close active ACP sessions and run `--repair-index` with a **new** backup path. The command takes and verifies its own snapshot before changing any fields. It resets invalid settings to the adapter defaults, drops invalid extra folder lists and clears damaged attachment layouts. Affected links or embedded resources can then appear as native text. Review settings and resupply extra folders when you reopen a repaired session.

Repair preserves the session IDs, prompt receipts and native logs. Neither command copies the separate native logs or image store. If SQLite's integrity check fails, preserve the original files for recovery. These commands cannot reconstruct a physically damaged database.
