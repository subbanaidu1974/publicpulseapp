/** Erasure and job registration for consultations (side effects at import). */
import { registerErasureSubjectsAsync, registerStoreErasureHookAsync } from "../core";
import { ConsultationStore } from "../../data/repos/consultations";
import { sdb } from "../surveys/db";
import { registerJob } from "../jobs";
import { runConsultationJobs } from "./registry";
import { feedbackKey } from "./types";

// Erasure (S-74 pattern): the person's feedback rows are found through their keyed pseudonyms and deleted. Published closing reports are
// frozen snapshots of aggregates and stay (they hold no row-level data). The subjects are read from the survey store (the consultation ids), the
// rows go in the survey store's transaction.
registerErasureSubjectsAsync("consultations", async (personId) => (await new ConsultationStore(sdb()).ids()).map((id) => feedbackKey(id, personId)));
registerStoreErasureHookAsync("survey", "consultations.feedback", async (subjects, db) => { await new ConsultationStore(db).eraseFeedback(subjects); });

// Closes consultations at closes_at and flags overdue closing reports in the public registry (S-36 c).
registerJob({ name: "consultations", intervalMs: 60_000, run: (now) => runConsultationJobs(now) });
