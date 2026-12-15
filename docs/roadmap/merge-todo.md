# Lead-only lines to apply at merge (wave 9)

Collected by the main thread from developer hand-backs. Each is already decided (see WAVE9_DECISIONS.md).

- [ ] .env.example: GRIEVANCE_OFFICER_NAME, GRIEVANCE_OFFICER_EMAIL, GRIEVANCE_OFFICER_ADDRESS, GRIEVANCE_CONTACT_STRICT (dev5, L18; all off or empty by default)
- [ ] .env.example and settings docs: PP_DB_CONNECT_WAIT_SECONDS (dev1, L19; default 10, 0 = off, MySQL stores only)
- [ ] package.json scripts: mail:dns-check, mail:deliverability, keys:drill (dev3, L20)
- [ ] .env.example: CIVIC_KMS_CONTRACT_REAL (dev3, L20; off by default)
- [ ] docs/RELEASE_GATE.md row 4 text (dev3, L20)
- [ ] .env.example: PILOT_LIMITS_ENABLED, PILOT_MANDALS, PILOT_INVITES_FILE (dev5, L21)
- [ ] OpenAPI and route-inventory lines for the 403 pilot_closed answer on /signup/request and /signup/email/request (dev5, L21)
