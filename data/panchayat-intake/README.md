# Panchayat intake folder

Put a results file you are allowed to use here, and import it with one command. Nothing is imported without your written approval of that exact file.

1. Save the file in this folder (a download from the commission, or a file sent to you). Do not commit it: this folder's `.gitignore` keeps everything except this README and the template out of git.
2. Get its fingerprint: `npx tsx scripts/panchayat-intake.ts --hash <file name>`.
3. Copy `approval.template.json` to `approval.json` and fill in every field yourself: the file name, the state (AP or TG), the fingerprint, the publisher, the licence key registered in `data/reference/licences.json`, the licence and terms as you read them, who approved it and the dates. The template is blank on purpose; no source is named for you. Leave `url` out if the file did not come from a page.
4. A column mapping (`mapping.json`) describes the file's columns. It is written once the real file has been seen.
5. Check first: `npx tsx scripts/panchayat-intake.ts --file <name> --mapping <mapping.json> --dry-run`. Then import: the same command without `--dry-run`. The command files your approval in `data/reference/panchayat/approved-sources.json` and runs the import (`scripts/panchayat-import.ts` does the checks).

The command refuses a file that has no approval, a file whose approval names a different fingerprint (the file changed after you approved it), a blank or incomplete approval, an unregistered licence key, and any file holding voter-level or personal columns.
