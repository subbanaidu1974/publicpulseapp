CREATE TABLE IF NOT EXISTS `bpoll_counts` (
  `poll_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `q` BIGINT NOT NULL,
  `opt` BIGINT NOT NULL,
  `n` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (`poll_id`, `q`, `opt`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `bpoll_done` (
  `poll_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `pseudonym` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`poll_id`, `pseudonym`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `bpoll_polls` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `title_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `title_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `intro_en` MEDIUMTEXT COLLATE utf8mb4_bin,
  `intro_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `questions_json` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `status` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL CHECK (status IN ('open','closed')),
  `created_by_pseudonym` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `opened_at` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `closes_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `closed_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `cancellations` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `reason_code` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `reason_text` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `actor_pseudonym` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_audio_files` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `clause_n` BIGINT NOT NULL,
  `group_key` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `file_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `mime` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `bytes` BIGINT NOT NULL,
  `sha256` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `path` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `uploader_pseudonym` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `uploaded_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `media_id` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`id`),
  UNIQUE KEY (`consultation_id`, `file_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_audio_reviews` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `clause_n` BIGINT NOT NULL,
  `group_key` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `file_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `reviewer_pseudonym` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY (`consultation_id`, `clause_n`, `group_key`, `file_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_burst` (
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `minute` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `n` BIGINT NOT NULL DEFAULT 0,
  `limited` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (`consultation_id`, `minute`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_comment_reviews` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `feedback_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `reviewer_pseudonym` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `reviewer_role` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY (`consultation_id`, `feedback_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_corrections` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `from_version` BIGINT NOT NULL,
  `to_version` BIGINT NOT NULL,
  `content_json` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `content_hash` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `reason_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `reason_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `creator_pseudonym` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('pending') CHECK (status IN ('pending','applied','rejected')),
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `decided_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_feedback` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `clause_n` BIGINT NOT NULL,
  `person_key` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `stance` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL CHECK (stance IN ('support','support_changes','oppose','unclear','prefer_not')),
  `comment` MEDIUMTEXT COLLATE utf8mb4_bin,
  `public_ok` BIGINT NOT NULL DEFAULT 0,
  `mod_verdict` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('none') CHECK (mod_verdict IN ('none','ok','hold','released')),
  `mod_reasons` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('[]'),
  `mandal` MEDIUMTEXT COLLATE utf8mb4_bin,
  `tier` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `quality` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('normal'),
  `net_key` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `updated_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `edits` BIGINT NOT NULL DEFAULT 0,
  `mod_rejected` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`),
  UNIQUE KEY (`consultation_id`, `clause_n`, `person_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_log` (
  `seq` BIGINT NOT NULL AUTO_INCREMENT,
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `kind` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `detail` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('{}'),
  PRIMARY KEY (`seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_machine_items` (
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `feedback_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `reviewer_name` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`consultation_id`, `feedback_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_panel_reviews` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `version` BIGINT NOT NULL,
  `content_hash` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `reviewer_pseudonym` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `decision` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL CHECK (decision IN ('approve','reject')),
  `notes` MEDIUMTEXT COLLATE utf8mb4_bin,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY (`consultation_id`, `content_hash`, `reviewer_pseudonym`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_reports` (
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('published') CHECK (status IN ('published')),
  `snapshot_json` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `snapshot_hash` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `publisher_pseudonym` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `published_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`consultation_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_responses` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `clause_n` BIGINT NOT NULL,
  `kind` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL CHECK (kind IN ('response','no_change')),
  `text_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `text_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `author_pseudonym` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY (`consultation_id`, `clause_n`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_themes` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `clause_n` BIGINT,
  `label_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `label_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `source` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL CHECK (source IN ('human','reviewer')),
  `author_role` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultation_versions` (
  `consultation_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `version` BIGINT NOT NULL,
  `content_json` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `content_hash` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `note_en` MEDIUMTEXT COLLATE utf8mb4_bin,
  `note_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`consultation_id`, `version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `consultations` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `creator_pseudonym` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `department` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `title_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `title_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `bill_ref` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `source_url` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `status` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_review','approved','open','closed','completed')),
  `scope_state` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `scope_units` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('{}'),
  `opens_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `closes_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `version` BIGINT NOT NULL DEFAULT 1,
  `content_hash` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `draft_json` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `registered_at` VARCHAR(190) COLLATE utf8mb4_bin,
  `approved_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `published_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `closed_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `completed_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `close_reason` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `panel_reviews` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `version` BIGINT NOT NULL,
  `wording_hash` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `reviewer_pseudonym` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `decision` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL CHECK (decision IN ('approve','reject')),
  `notes` MEDIUMTEXT COLLATE utf8mb4_bin,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY (`survey_id`, `wording_hash`, `reviewer_pseudonym`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `response_journal` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `payload_enc` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `spent_token` (
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `token_hash` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`survey_id`, `token_hash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_lock` (
  `name` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `n` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_meta` (
  `key` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `value` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_options` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `question_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `ord` BIGINT NOT NULL,
  `label_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `label_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `prefer_not` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_query_budget` (
  `day` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `bucket` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `n` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (`day`, `survey_id`, `bucket`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_questions` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `ord` BIGINT NOT NULL,
  `kind` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL CHECK (kind IN ('single','multi','scale5')),
  `text_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `text_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `max_select` BIGINT,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_quota_events` (
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `org_kind` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `quota_key` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `quota_class` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `at` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`survey_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_registry_log` (
  `seq` BIGINT NOT NULL AUTO_INCREMENT,
  `survey_id` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `kind` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `detail` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('{}'),
  PRIMARY KEY (`seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_response` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `answers` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `age_band` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `gender` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `tier` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `quality` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `mandal` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_response_assisted` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `answers` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `age_band` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `gender` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `tier` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `quality` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `mandal` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `channel` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL CHECK (channel = 'assisted'),
  `platform_linkable` BIGINT NOT NULL CHECK (platform_linkable = 1),
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_results` (
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `topic_class` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `state` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `snapshot` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `method` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `sha256` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `method_sha256` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `code_version` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `published_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`survey_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_signing_key` (
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `key_class` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL CHECK (key_class IN ('T1','T2','T1_LOW','T2_LOW')),
  `n_b64` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `e_b64` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `bits` BIGINT NOT NULL,
  `d_enc` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`survey_id`, `key_class`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `survey_versions` (
  `survey_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `version` BIGINT NOT NULL,
  `wording_json` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `wording_hash` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `registered_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`survey_id`, `version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `surveys` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `creator_pseudonym` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `creator_org_kind` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL CHECK (creator_org_kind IN ('party','government','civil_society','media','academic','platform')),
  `creator_org_code` MEDIUMTEXT COLLATE utf8mb4_bin,
  `department` MEDIUMTEXT COLLATE utf8mb4_bin,
  `topic_class` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL CHECK (topic_class IN ('issue_service','bill','political','election_choice')),
  `election_choice` BIGINT NOT NULL DEFAULT 0,
  `title_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `title_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `status` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_review','approved','open','closed','cancelled')),
  `scope_state` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `scope_units` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('{}'),
  `opens_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `closes_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `version` BIGINT NOT NULL DEFAULT 1,
  `wording_hash` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `registered_at` VARCHAR(190) COLLATE utf8mb4_bin,
  `approved_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `opened_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `closed_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `close_reason` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE INDEX `idx_bpoll_polls_status` ON `bpoll_polls` (`status`, `opened_at`);

CREATE INDEX `fk_cancellations_survey_id` ON `cancellations` (`survey_id`);

CREATE INDEX `fk_consultation_audio_files_consultation_id` ON `consultation_audio_files` (`consultation_id`);

CREATE INDEX `fk_consultation_audio_reviews_consultation_id` ON `consultation_audio_reviews` (`consultation_id`);

CREATE INDEX `fk_consultation_comment_reviews_consultation_id` ON `consultation_comment_reviews` (`consultation_id`);

CREATE INDEX `fk_consultation_corrections_consultation_id` ON `consultation_corrections` (`consultation_id`);

CREATE INDEX `fk_consultation_feedback_consultation_id` ON `consultation_feedback` (`consultation_id`);

CREATE INDEX `idx_consultation_feedback_c` ON `consultation_feedback` (`consultation_id`, `clause_n`);

CREATE INDEX `idx_consultation_feedback_p` ON `consultation_feedback` (`person_key`);

CREATE INDEX `idx_consultation_log` ON `consultation_log` (`consultation_id`, `seq`);

CREATE INDEX `fk_consultation_machine_items_consultation_id` ON `consultation_machine_items` (`consultation_id`);

CREATE INDEX `fk_consultation_panel_reviews_consultation_id` ON `consultation_panel_reviews` (`consultation_id`);

CREATE INDEX `fk_consultation_reports_consultation_id` ON `consultation_reports` (`consultation_id`);

CREATE INDEX `fk_consultation_responses_consultation_id` ON `consultation_responses` (`consultation_id`);

CREATE INDEX `fk_consultation_themes_consultation_id` ON `consultation_themes` (`consultation_id`);

CREATE INDEX `fk_consultation_versions_consultation_id` ON `consultation_versions` (`consultation_id`);

CREATE INDEX `idx_consultations_creator` ON `consultations` (`creator_pseudonym`);

CREATE INDEX `idx_consultations_status` ON `consultations` (`status`, `registered_at`);

CREATE INDEX `fk_panel_reviews_survey_id` ON `panel_reviews` (`survey_id`);

CREATE INDEX `fk_survey_options_question_id` ON `survey_options` (`question_id`);

CREATE INDEX `idx_survey_options_question` ON `survey_options` (`question_id`, `ord`);

CREATE INDEX `fk_survey_questions_survey_id` ON `survey_questions` (`survey_id`);

CREATE INDEX `idx_survey_questions_survey` ON `survey_questions` (`survey_id`, `ord`);

CREATE INDEX `fk_survey_quota_events_survey_id` ON `survey_quota_events` (`survey_id`);

CREATE INDEX `idx_quota_events` ON `survey_quota_events` (`org_kind`, `quota_key`, `at`);

CREATE INDEX `idx_survey_response_survey` ON `survey_response` (`survey_id`);

CREATE INDEX `idx_survey_response_assisted_survey` ON `survey_response_assisted` (`survey_id`);

CREATE INDEX `fk_survey_versions_survey_id` ON `survey_versions` (`survey_id`);

CREATE INDEX `idx_surveys_creator` ON `surveys` (`creator_pseudonym`);

CREATE INDEX `idx_surveys_status` ON `surveys` (`status`, `registered_at`);

ALTER TABLE `cancellations` ADD CONSTRAINT `fk_cancellations_survey_id` FOREIGN KEY (`survey_id`) REFERENCES `surveys` (`id`);

ALTER TABLE `consultation_audio_files` ADD CONSTRAINT `fk_consultation_audio_files_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `consultation_audio_reviews` ADD CONSTRAINT `fk_consultation_audio_reviews_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `consultation_comment_reviews` ADD CONSTRAINT `fk_consultation_comment_reviews_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `consultation_corrections` ADD CONSTRAINT `fk_consultation_corrections_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `consultation_feedback` ADD CONSTRAINT `fk_consultation_feedback_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `consultation_machine_items` ADD CONSTRAINT `fk_consultation_machine_items_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `consultation_panel_reviews` ADD CONSTRAINT `fk_consultation_panel_reviews_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `consultation_reports` ADD CONSTRAINT `fk_consultation_reports_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `consultation_responses` ADD CONSTRAINT `fk_consultation_responses_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `consultation_themes` ADD CONSTRAINT `fk_consultation_themes_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `consultation_versions` ADD CONSTRAINT `fk_consultation_versions_consultation_id` FOREIGN KEY (`consultation_id`) REFERENCES `consultations` (`id`);

ALTER TABLE `panel_reviews` ADD CONSTRAINT `fk_panel_reviews_survey_id` FOREIGN KEY (`survey_id`) REFERENCES `surveys` (`id`);

ALTER TABLE `survey_options` ADD CONSTRAINT `fk_survey_options_question_id` FOREIGN KEY (`question_id`) REFERENCES `survey_questions` (`id`);

ALTER TABLE `survey_questions` ADD CONSTRAINT `fk_survey_questions_survey_id` FOREIGN KEY (`survey_id`) REFERENCES `surveys` (`id`);

ALTER TABLE `survey_quota_events` ADD CONSTRAINT `fk_survey_quota_events_survey_id` FOREIGN KEY (`survey_id`) REFERENCES `surveys` (`id`);

ALTER TABLE `survey_versions` ADD CONSTRAINT `fk_survey_versions_survey_id` FOREIGN KEY (`survey_id`) REFERENCES `surveys` (`id`);

CREATE TRIGGER `cancellations_no_delete` BEFORE DELETE ON `cancellations` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `cancellations_no_update` BEFORE UPDATE ON `cancellations` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `consultation_log_no_delete` BEFORE DELETE ON `consultation_log` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `consultation_log_no_update` BEFORE UPDATE ON `consultation_log` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `consultation_panel_no_delete` BEFORE DELETE ON `consultation_panel_reviews` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `consultation_panel_no_update` BEFORE UPDATE ON `consultation_panel_reviews` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `consultation_reports_no_delete` BEFORE DELETE ON `consultation_reports` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `consultation_reports_no_update` BEFORE UPDATE ON `consultation_reports` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `consultation_versions_no_delete` BEFORE DELETE ON `consultation_versions` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `consultation_versions_no_update` BEFORE UPDATE ON `consultation_versions` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `consultations_completed_needs_report` BEFORE UPDATE ON `consultations` FOR EACH ROW BEGIN IF NEW.status = 'completed' AND NOT EXISTS (SELECT 1 FROM consultation_reports r WHERE r.consultation_id = NEW.id AND r.status = 'published') THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'closing_report_required'; END IF; END;

CREATE TRIGGER `consultations_content_frozen` BEFORE UPDATE ON `consultations` FOR EACH ROW BEGIN IF OLD.status <> 'draft' AND (NOT (CAST(NEW.`draft_json` AS BINARY) <=> CAST(OLD.`draft_json` AS BINARY)) OR NOT (CAST(NEW.`title_en` AS BINARY) <=> CAST(OLD.`title_en` AS BINARY)) OR NOT (CAST(NEW.`title_te` AS BINARY) <=> CAST(OLD.`title_te` AS BINARY)) OR NOT (CAST(NEW.`department` AS BINARY) <=> CAST(OLD.`department` AS BINARY)) OR NOT (CAST(NEW.`bill_ref` AS BINARY) <=> CAST(OLD.`bill_ref` AS BINARY)) OR NOT (CAST(NEW.`source_url` AS BINARY) <=> CAST(OLD.`source_url` AS BINARY)) OR NOT (CAST(NEW.`scope_state` AS BINARY) <=> CAST(OLD.`scope_state` AS BINARY)) OR NOT (CAST(NEW.`scope_units` AS BINARY) <=> CAST(OLD.`scope_units` AS BINARY)) OR NOT (CAST(NEW.`opens_at` AS BINARY) <=> CAST(OLD.`opens_at` AS BINARY)) OR NOT (CAST(NEW.`closes_at` AS BINARY) <=> CAST(OLD.`closes_at` AS BINARY)) OR NOT (CAST(NEW.`creator_pseudonym` AS BINARY) <=> CAST(OLD.`creator_pseudonym` AS BINARY))) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'content_frozen'; END IF; END;

CREATE TRIGGER `consultations_no_delete` BEFORE DELETE ON `consultations` FOR EACH ROW BEGIN IF OLD.status <> 'draft' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only'; END IF; END;

CREATE TRIGGER `consultations_status_forward` BEFORE UPDATE ON `consultations` FOR EACH ROW BEGIN IF (OLD.status IN ('closed','completed') AND NEW.status <> OLD.status AND NOT (OLD.status = 'closed' AND NEW.status = 'completed')) OR (OLD.status IN ('approved','open') AND NEW.status IN ('draft','in_review')) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'status_cannot_go_back'; END IF; END;

CREATE TRIGGER `panel_reviews_no_delete` BEFORE DELETE ON `panel_reviews` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `panel_reviews_no_update` BEFORE UPDATE ON `panel_reviews` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `registry_log_no_delete` BEFORE DELETE ON `survey_registry_log` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `registry_log_no_update` BEFORE UPDATE ON `survey_registry_log` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `survey_options_frozen_d` BEFORE DELETE ON `survey_options` FOR EACH ROW BEGIN IF (SELECT s.status FROM survey_questions q JOIN surveys s ON s.id = q.survey_id WHERE q.id = OLD.question_id) <> 'draft' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'wording_frozen'; END IF; END;

CREATE TRIGGER `survey_options_frozen_i` BEFORE INSERT ON `survey_options` FOR EACH ROW BEGIN IF (SELECT s.status FROM survey_questions q JOIN surveys s ON s.id = q.survey_id WHERE q.id = NEW.question_id) <> 'draft' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'wording_frozen'; END IF; END;

CREATE TRIGGER `survey_options_frozen_u` BEFORE UPDATE ON `survey_options` FOR EACH ROW BEGIN IF (SELECT s.status FROM survey_questions q JOIN surveys s ON s.id = q.survey_id WHERE q.id = OLD.question_id) <> 'draft' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'wording_frozen'; END IF; END;

CREATE TRIGGER `survey_questions_frozen_d` BEFORE DELETE ON `survey_questions` FOR EACH ROW BEGIN IF (SELECT status FROM surveys WHERE id = OLD.survey_id) <> 'draft' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'wording_frozen'; END IF; END;

CREATE TRIGGER `survey_questions_frozen_i` BEFORE INSERT ON `survey_questions` FOR EACH ROW BEGIN IF (SELECT status FROM surveys WHERE id = NEW.survey_id) <> 'draft' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'wording_frozen'; END IF; END;

CREATE TRIGGER `survey_questions_frozen_u` BEFORE UPDATE ON `survey_questions` FOR EACH ROW BEGIN IF (SELECT status FROM surveys WHERE id = OLD.survey_id) <> 'draft' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'wording_frozen'; END IF; END;

CREATE TRIGGER `survey_results_no_delete` BEFORE DELETE ON `survey_results` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'published survey figures are immutable';

CREATE TRIGGER `survey_results_no_update` BEFORE UPDATE ON `survey_results` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'published survey figures are immutable';

CREATE TRIGGER `survey_versions_no_delete` BEFORE DELETE ON `survey_versions` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `survey_versions_no_update` BEFORE UPDATE ON `survey_versions` FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only';

CREATE TRIGGER `surveys_no_delete` BEFORE DELETE ON `surveys` FOR EACH ROW BEGIN IF OLD.status <> 'draft' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registry_append_only'; END IF; END;

CREATE TRIGGER `surveys_status_forward` BEFORE UPDATE ON `surveys` FOR EACH ROW BEGIN IF (OLD.status IN ('closed','cancelled') AND NEW.status <> OLD.status) OR (OLD.status IN ('approved','open') AND NEW.status IN ('draft','in_review')) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'status_cannot_go_back'; END IF; END;

CREATE TRIGGER `surveys_wording_frozen` BEFORE UPDATE ON `surveys` FOR EACH ROW BEGIN IF OLD.status <> 'draft' AND (NOT (CAST(NEW.`title_en` AS BINARY) <=> CAST(OLD.`title_en` AS BINARY)) OR NOT (CAST(NEW.`title_te` AS BINARY) <=> CAST(OLD.`title_te` AS BINARY)) OR NOT (CAST(NEW.`topic_class` AS BINARY) <=> CAST(OLD.`topic_class` AS BINARY)) OR NOT (CAST(NEW.`election_choice` AS BINARY) <=> CAST(OLD.`election_choice` AS BINARY)) OR NOT (CAST(NEW.`scope_state` AS BINARY) <=> CAST(OLD.`scope_state` AS BINARY)) OR NOT (CAST(NEW.`scope_units` AS BINARY) <=> CAST(OLD.`scope_units` AS BINARY)) OR NOT (CAST(NEW.`opens_at` AS BINARY) <=> CAST(OLD.`opens_at` AS BINARY)) OR NOT (CAST(NEW.`closes_at` AS BINARY) <=> CAST(OLD.`closes_at` AS BINARY)) OR NOT (CAST(NEW.`wording_hash` AS BINARY) <=> CAST(OLD.`wording_hash` AS BINARY)) OR NOT (CAST(NEW.`version` AS BINARY) <=> CAST(OLD.`version` AS BINARY)) OR NOT (CAST(NEW.`department` AS BINARY) <=> CAST(OLD.`department` AS BINARY)) OR NOT (CAST(NEW.`creator_org_kind` AS BINARY) <=> CAST(OLD.`creator_org_kind` AS BINARY)) OR NOT (CAST(NEW.`creator_org_code` AS BINARY) <=> CAST(OLD.`creator_org_code` AS BINARY)) OR NOT (CAST(NEW.`creator_pseudonym` AS BINARY) <=> CAST(OLD.`creator_pseudonym` AS BINARY))) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'wording_frozen'; END IF; END;
