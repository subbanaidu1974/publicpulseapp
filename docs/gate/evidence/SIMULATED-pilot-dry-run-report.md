# SIMULATED pilot dry run: synthetic participants, not a real pilot

Generated at repository commit `d3bc0e7` (the commit before the one that saved this file).

**This report is SIMULATED. Every participant, phone number, mandal name, stratum and answer in it was invented by a test (`tests/pilot/dry-run.test.ts`). It says nothing about any real mandal or person. It is NOT evidence for release gate row 3 and must never be filed under `docs/gate/03/`. Gate rows stay unticked.**

## What was run
1. Pilot limits switched on (`PILOT_LIMITS_ENABLED=1`) with 3 named mandals and an invitation file of keyed hashes (S-308).
2. 48 invited SYNTHETIC people signed up through the real sign-up routes: 48 succeeded.
3. Refused as the pilot rules say: 6 invited people in a mandal outside the pilot, 4 people with no invitation.
4. One SYNTHETIC survey was answered through the blind-credential flow: 32 answers sent, 32 stored.
5. The invited and responded counts per stratum went through the same analysis as `npm run pilot:skew` (minimum cell size set to 5 because the cohort is small; the tool default is 30).

## Skew report (SIMULATED)

```
Pilot skew report - SIMULATED three-mandal pilot (invented participants)
minimum cell 5; skew band 0.8 to 1.25; index warning below 0.9

gender: invited 48, responded 32, overall rate 66.7%
  female             n=   24 resp=    8 rate= 33.3% skew=0.50 ref=n/a [under_responding]
  male               n=   24 resp=   24 rate=100.0% skew=1.50 ref=n/a [over_responding]
  representativeness index: n/a (no reference); invited-frame index: n/a; rate disparity (max/min, reliable cells): 3.00
age_band: invited 48, responded 32, overall rate 66.7%
  18-29              n=   12 resp=   12 rate=100.0% skew=1.50 ref=n/a [over_responding]
  30-49              n=   12 resp=    4 rate= 33.3% skew=0.50 ref=n/a [below_min_cell(5)]
  50-64              n=   12 resp=   12 rate=100.0% skew=1.50 ref=n/a [over_responding]
  65+                n=   12 resp=    4 rate= 33.3% skew=0.50 ref=n/a [below_min_cell(5)]
  representativeness index: n/a (no reference); invited-frame index: n/a; rate disparity (max/min, reliable cells): 1.00
phone_ownership: invited 48, responded 32, overall rate 66.7%
  own phone          n=   32 resp=   24 rate= 75.0% skew=1.13 ref=n/a 
  shared phone       n=   16 resp=    8 rate= 50.0% skew=0.75 ref=n/a [under_responding]
  representativeness index: n/a (no reference); invited-frame index: n/a; rate disparity (max/min, reliable cells): 1.50
shared_sim: invited 48, responded 32, overall rate 66.7%
  shared SIM         n=   16 resp=    8 rate= 50.0% skew=0.75 ref=n/a [under_responding]
  single adult SIM   n=   32 resp=   24 rate= 75.0% skew=1.13 ref=n/a 
  representativeness index: n/a (no reference); invited-frame index: n/a; rate disparity (max/min, reliable cells): 1.50

Flagged: 
  gender/female: under_responding
  gender/male: over_responding
  gender: no_reference
  age_band/18-29: over_responding
  age_band/30-49: below_min_cell(5)
  age_band/50-64: over_responding
  age_band/65+: below_min_cell(5)
  age_band: no_reference
  phone_ownership/shared phone: under_responding
  phone_ownership: no_reference
  shared_sim/shared SIM: under_responding
  shared_sim: no_reference

Caveats:
  Pilot results are a signal, not a representative sample: phone ownership, gender and age skew who participates.
  Electoral-roll marginals are not available; Census 2011 gives sex (all ages) and SC/ST only. Age-band and phone-ownership references must come from a cited source supplied by a human.
  Strata below the minimum cell size are flagged and must not be reported as findings.
  The thresholds (skew band, index warning) are screening defaults chosen for this tool, not standards.
```

## What this does and does not show
* It shows that the sign-up limits, the survey flow and the skew tool work together on invented data.
* It does not show anything about response rates, skew or representativeness of any real population. The response pattern was written into the test.
* The real dry run needs a real pilot (S-182 stays blocked) and its aggregate counts supplied by a human.
