# SAMPLE restore drill report (TEMPLATE: every result field is empty)

Copy this file for each drill and fill it in by hand while the drill runs. A copy that records a real drill from a real off-server place may drop the word SAMPLE from its heading and file name; a rehearsal on this laptop, or with a stand-in place such as a local MinIO, keeps the word SIMULATED or SAMPLE in both (wave 9 decision L17). Nothing in this file is filled in by a script.

## What is being drilled

- Drill kind (real drill from the off-server place / SIMULATED rehearsal on a stand-in): 
- Date and start time (UTC): 
- Who ran it: 
- Who watched it: 
- Release / commit of the scripts used: 
- Where the backup and logs were fetched from (name the place; "local MinIO" is a stand-in, not an off-server copy): 

## Targets (decision D6, proposed, not yet confirmed by the owner)

- Lose at most 5 minutes of changes.
- Back in service within 1 hour.

## Times (UTC, from the clock, not estimated)

| moment | time |
| --- | --- |
| last change that was committed before the loss | |
| the loss (server destroyed or database dropped) | |
| the person noticed | |
| restore started | |
| dump loaded | |
| logs replayed up to | |
| first successful sign-in on the restored service | |

## Results

- Changes lost (last committed change minus the moment restored to): 
- Time from the loss to a user signed in: 
- Time from restore started to a user signed in: 
- Within 5 minutes of loss (yes / no): 
- Within 1 hour of recovery (yes / no): 
- Row counts compared with the source (per database): 
- Audit chain verified after the restore (yes / no): 
- `backup-age.sh` output before the loss (paste): 
- What went wrong or was slow: 
- What was done by hand that a script should do: 

## Not covered by this drill (fill in honestly)

- Was a copy fetched from a place other than the server that was lost: 
- Was the backup key fetched from a place other than the server that was lost: 

## Sign-off

Data owner (name): 

Signature: 

Date: 
