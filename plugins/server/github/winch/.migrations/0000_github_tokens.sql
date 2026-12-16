CREATE TABLE `github_tokens` (
	`host` text PRIMARY KEY NOT NULL,
	`account_login` text,
	`token_ciphertext` text NOT NULL,
	`token_iv` text NOT NULL,
	`token_tag` text NOT NULL,
	`key_fingerprint` text NOT NULL,
	`invalidated_at` integer,
	`invalidated_reason` text,
	`updated_at` integer NOT NULL
);
