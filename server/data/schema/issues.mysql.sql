CREATE TABLE IF NOT EXISTS `admin_unit` (
  `lgd_code` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `level` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `name_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `name_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `parent_lgd` MEDIUMTEXT COLLATE utf8mb4_bin,
  `valid_from` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `valid_to` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`lgd_code`, `valid_from`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `assist_pair` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `village_lgd` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `label` MEDIUMTEXT COLLATE utf8mb4_bin,
  `member_a` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `member_b` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `formed_by` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('active'),
  `suspended_reason` MEDIUMTEXT COLLATE utf8mb4_bin,
  `suspended_by` MEDIUMTEXT COLLATE utf8mb4_bin,
  `suspended_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `reinstated_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `assist_recheck` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `record_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `reviewer_id` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `outcome` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `note` MEDIUMTEXT COLLATE utf8mb4_bin,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY (`record_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `assisted_record` (
  `issue_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `pair_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `village_lgd` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `consent_by_a` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `consent_by_b` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `consent_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `receipt_code_hash` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `recheck_state` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL DEFAULT 'not_sampled',
  `recheck_due` VARCHAR(190) COLLATE utf8mb4_bin,
  `flagged` BIGINT NOT NULL DEFAULT 0,
  `deleted_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `created_at` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`issue_id`),
  UNIQUE KEY (`receipt_code_hash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `assisted_switch_request` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `action` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `reason` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `requested_by` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('pending'),
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `expires_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `decided_by` MEDIUMTEXT COLLATE utf8mb4_bin,
  `decided_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `target` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `eci_budget_line` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `scope` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `state` MEDIUMTEXT COLLATE utf8mb4_bin,
  `label` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `planned_inr` BIGINT NOT NULL,
  `spent_inr` BIGINT NOT NULL DEFAULT 0,
  `note` MEDIUMTEXT COLLATE utf8mb4_bin,
  `updated_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `eci_requirement` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `scope` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `state` MEDIUMTEXT COLLATE utf8mb4_bin,
  `title` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `detail` MEDIUMTEXT COLLATE utf8mb4_bin,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('open'),
  `stream_id` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `updated_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `eci_schedule_item` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `state` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `election` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `phase` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `on_date` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('proposed'),
  `source_url` MEDIUMTEXT COLLATE utf8mb4_bin,
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `eci_stream` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `title_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `owner` MEDIUMTEXT COLLATE utf8mb4_bin,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('not_started'),
  `progress` BIGINT NOT NULL DEFAULT 0,
  `updated_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `eci_stream_log` (
  `seq` BIGINT NOT NULL AUTO_INCREMENT,
  `stream_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `actor_id` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `note` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `grievance_link` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `issue_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `system` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `reference` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `requested_by` MEDIUMTEXT COLLATE utf8mb4_bin,
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `updated_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY (`issue_id`, `system`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `hamlet` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `name_en` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `name_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `village_lgd` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `reviewed` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `issue` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `category` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `desc_en` MEDIUMTEXT COLLATE utf8mb4_bin,
  `desc_te` MEDIUMTEXT COLLATE utf8mb4_bin,
  `photo_ref` MEDIUMTEXT COLLATE utf8mb4_bin,
  `lat` DOUBLE,
  `lon` DOUBLE,
  `village_lgd` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `department` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `moderation` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL DEFAULT 'ok',
  `reporter_id` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `created_at` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `updated_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `sla_due` VARCHAR(190) COLLATE utf8mb4_bin,
  `esc_level` BIGINT NOT NULL DEFAULT 0,
  `jurisdiction_lgd` MEDIUMTEXT COLLATE utf8mb4_bin,
  `assigned_officer` MEDIUMTEXT COLLATE utf8mb4_bin,
  `resolved_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `confirm_deadline` MEDIUMTEXT COLLATE utf8mb4_bin,
  `confirm_basis` MEDIUMTEXT COLLATE utf8mb4_bin,
  `moderation_reason` MEDIUMTEXT COLLATE utf8mb4_bin,
  `voice_ref` MEDIUMTEXT COLLATE utf8mb4_bin,
  `gps_enc` MEDIUMTEXT COLLATE utf8mb4_bin,
  `gps_exact_until` MEDIUMTEXT COLLATE utf8mb4_bin,
  `mod_escalated` BIGINT NOT NULL DEFAULT 0,
  `channel` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL DEFAULT 'app',
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `issue_appeal` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `issue_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `person_id` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `reason` MEDIUMTEXT COLLATE utf8mb4_bin,
  `status` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `at` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `decided_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `issue_event` (
  `seq` BIGINT NOT NULL AUTO_INCREMENT,
  `issue_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `type` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin,
  `village_lgd` MEDIUMTEXT COLLATE utf8mb4_bin,
  `category` MEDIUMTEXT COLLATE utf8mb4_bin,
  `department` MEDIUMTEXT COLLATE utf8mb4_bin,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `issue_me_too` (
  `issue_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `person_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `self` BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (`issue_id`, `person_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `issue_media` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `owner_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `kind` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `mime` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `bytes` BIGINT NOT NULL,
  `file` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `issue_id` MEDIUMTEXT COLLATE utf8mb4_bin,
  `created_at` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `retain_until` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `issue_sample` (
  `issue_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `person_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `vote` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`issue_id`, `person_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `ivr_call` (
  `call_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `phone_enc` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `state` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `category` MEDIUMTEXT COLLATE utf8mb4_bin,
  `reference_id` MEDIUMTEXT COLLATE utf8mb4_bin,
  `last_ref` MEDIUMTEXT COLLATE utf8mb4_bin,
  `adults_enc` MEDIUMTEXT COLLATE utf8mb4_bin,
  `person_enc` MEDIUMTEXT COLLATE utf8mb4_bin,
  `person_keys` MEDIUMTEXT COLLATE utf8mb4_bin,
  `needs_pin` BIGINT NOT NULL DEFAULT 0,
  `verified` BIGINT NOT NULL DEFAULT 0,
  `turns` BIGINT NOT NULL DEFAULT 0,
  `created_at` BIGINT NOT NULL,
  `expires_at` BIGINT NOT NULL,
  `dialect` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`call_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `lexicon_change` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `op` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `list` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `term` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `status` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `proposer_id` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `approvals` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('[]'),
  `rejected_by` MEDIUMTEXT COLLATE utf8mb4_bin,
  `note` MEDIUMTEXT COLLATE utf8mb4_bin,
  `created_at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `decided_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `applied_version` BIGINT,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `moderation_action` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `issue_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `actor_id` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `decision` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `note` MEDIUMTEXT COLLATE utf8mb4_bin,
  `reasons` MEDIUMTEXT COLLATE utf8mb4_bin,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `officer_rebuttal` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `issue_id` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `officer_tag` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `text` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `at` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `author_id` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `rep_reply` (
  `id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `issue_id` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `version` BIGINT NOT NULL,
  `author_id` MEDIUMTEXT COLLATE utf8mb4_bin,
  `constituency` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `body` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL,
  `scheme_tags` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('[]'),
  `status` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `hold_reasons` MEDIUMTEXT COLLATE utf8mb4_bin NOT NULL DEFAULT ('[]'),
  `note` MEDIUMTEXT COLLATE utf8mb4_bin,
  `decided_by` MEDIUMTEXT COLLATE utf8mb4_bin,
  `decided_at` MEDIUMTEXT COLLATE utf8mb4_bin,
  `created_at` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY (`issue_id`, `version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS `village_constituency` (
  `village_lgd` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `constituency_lgd` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `valid_from` VARCHAR(190) COLLATE utf8mb4_bin NOT NULL,
  `valid_to` MEDIUMTEXT COLLATE utf8mb4_bin,
  PRIMARY KEY (`village_lgd`, `constituency_lgd`, `valid_from`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE INDEX `assist_pair_members` ON `assist_pair` (`member_a`, `member_b`);

CREATE INDEX `assisted_record_pair` ON `assisted_record` (`pair_id`, `created_at`);

CREATE INDEX `assisted_record_queue` ON `assisted_record` (`recheck_state`, `recheck_due`);

CREATE INDEX `eci_stream_log_stream` ON `eci_stream_log` (`stream_id`, `seq`);

CREATE INDEX `issue_channel` ON `issue` (`channel`);

CREATE INDEX `issue_due` ON `issue` (`moderation`, `sla_due`, `id`);

CREATE INDEX `issue_moderation` ON `issue` (`moderation`, `created_at`, `id`);

CREATE INDEX `issue_village` ON `issue` (`village_lgd`, `category`);

CREATE INDEX `issue_village_created` ON `issue` (`village_lgd`, `created_at`, `id`);

CREATE INDEX `issue_appeal_issue` ON `issue_appeal` (`issue_id`, `status`, `at`);

CREATE INDEX `issue_event_issue` ON `issue_event` (`issue_id`, `seq`);

CREATE INDEX `issue_media_owner` ON `issue_media` (`owner_id`, `created_at`);

CREATE INDEX `ivr_call_expiry` ON `ivr_call` (`expires_at`);

CREATE INDEX `moderation_action_issue` ON `moderation_action` (`issue_id`);

CREATE INDEX `rep_reply_status` ON `rep_reply` (`status`, `created_at`);
