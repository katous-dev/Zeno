CREATE TYPE "public"."access_key_scope" AS ENUM('read_only', 'write_only', 'read_write');--> statement-breakpoint
CREATE TYPE "public"."access_key_status" AS ENUM('active', 'revoked', 'expired');--> statement-breakpoint
CREATE TYPE "public"."auth_token_type" AS ENUM('verify_email', 'reset_password');--> statement-breakpoint
CREATE TYPE "public"."user_role" AS ENUM('user', 'super_admin');--> statement-breakpoint
CREATE TYPE "public"."user_status" AS ENUM('pending', 'active', 'suspended');--> statement-breakpoint
CREATE TABLE "plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" varchar(32) NOT NULL,
	"name" varchar(64) NOT NULL,
	"max_storage_bytes" bigint NOT NULL,
	"max_buckets" smallint NOT NULL,
	"max_access_keys" smallint NOT NULL,
	"max_file_size_bytes" bigint NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plans_code_unique" UNIQUE("code"),
	CONSTRAINT "chk_plans_max_storage_pos" CHECK ("plans"."max_storage_bytes" > 0),
	CONSTRAINT "chk_plans_max_buckets_pos" CHECK ("plans"."max_buckets" > 0),
	CONSTRAINT "chk_plans_max_keys_pos" CHECK ("plans"."max_access_keys" > 0),
	CONSTRAINT "chk_plans_max_file_pos" CHECK ("plans"."max_file_size_bytes" > 0)
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" varchar(255) NOT NULL,
	"password_hash" text NOT NULL,
	"full_name" varchar(120) NOT NULL,
	"role" "user_role" DEFAULT 'user' NOT NULL,
	"status" "user_status" DEFAULT 'pending' NOT NULL,
	"plan_id" uuid NOT NULL,
	"custom_storage_bytes" bigint,
	"is_over_quota" boolean DEFAULT false NOT NULL,
	"rustfs_iam_user" varchar(64) NOT NULL,
	"bucket_prefix" varchar(10) NOT NULL,
	"iam_provisioned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_rustfs_iam_user_unique" UNIQUE("rustfs_iam_user"),
	CONSTRAINT "users_bucket_prefix_unique" UNIQUE("bucket_prefix"),
	CONSTRAINT "chk_users_email_lower" CHECK ("users"."email" = lower("users"."email")),
	CONSTRAINT "chk_users_custom_storage_pos" CHECK ("users"."custom_storage_bytes" IS NULL OR "users"."custom_storage_bytes" > 0)
);
--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"refresh_token_hash" varchar(64) NOT NULL,
	"ip_address" "inet",
	"user_agent" text,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_sessions_refresh_token_hash_unique" UNIQUE("refresh_token_hash")
);
--> statement-breakpoint
CREATE TABLE "auth_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"type" "auth_token_type" NOT NULL,
	"token_hash" varchar(64) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "buckets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"display_name" varchar(40) NOT NULL,
	"rustfs_bucket_name" varchar(63) NOT NULL,
	"quota_bytes" bigint NOT NULL,
	"used_bytes_cached" bigint DEFAULT 0 NOT NULL,
	"object_count_cached" bigint DEFAULT 0 NOT NULL,
	"usage_synced_at" timestamp with time zone,
	"is_public_read" boolean DEFAULT false NOT NULL,
	"public_access_block" boolean DEFAULT true NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_buckets_quota_pos" CHECK ("buckets"."quota_bytes" > 0),
	CONSTRAINT "chk_buckets_used_non_neg" CHECK ("buckets"."used_bytes_cached" >= 0),
	CONSTRAINT "chk_buckets_count_non_neg" CHECK ("buckets"."object_count_cached" >= 0)
);
--> statement-breakpoint
CREATE TABLE "access_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bucket_id" uuid,
	"name" varchar(100) NOT NULL,
	"access_key_id" varchar(64) NOT NULL,
	"scope" "access_key_scope" DEFAULT 'read_write' NOT NULL,
	"status" "access_key_status" DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_keys_access_key_id_unique" UNIQUE("access_key_id")
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_logs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"actor_user_id" uuid,
	"target_user_id" uuid,
	"action" varchar(64) NOT NULL,
	"resource_type" varchar(32) NOT NULL,
	"resource_id" varchar(64),
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"ip_address" "inet",
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_tokens" ADD CONSTRAINT "auth_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buckets" ADD CONSTRAINT "buckets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_keys" ADD CONSTRAINT "access_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_keys" ADD CONSTRAINT "access_keys_bucket_id_buckets_id_fk" FOREIGN KEY ("bucket_id") REFERENCES "public"."buckets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_target_user_id_users_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_users_status_created" ON "users" USING btree ("status","created_at" desc);--> statement-breakpoint
CREATE INDEX "idx_users_plan_id" ON "users" USING btree ("plan_id");--> statement-breakpoint
CREATE INDEX "idx_auth_sessions_user_active" ON "auth_sessions" USING btree ("user_id","created_at" desc) WHERE "auth_sessions"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "idx_auth_tokens_user_type" ON "auth_tokens" USING btree ("user_id","type") WHERE "auth_tokens"."used_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_buckets_user_display_active" ON "buckets" USING btree ("user_id","display_name") WHERE "buckets"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_buckets_rustfs_name_active" ON "buckets" USING btree ("rustfs_bucket_name") WHERE "buckets"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "idx_buckets_user_active" ON "buckets" USING btree ("user_id","created_at" desc) INCLUDE ("quota_bytes","used_bytes_cached") WHERE "buckets"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "idx_access_keys_user_created" ON "access_keys" USING btree ("user_id","created_at" desc);--> statement-breakpoint
CREATE INDEX "idx_access_keys_expiring" ON "access_keys" USING btree ("expires_at") WHERE "access_keys"."status" = 'active' AND "access_keys"."expires_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_audit_logs_target_cursor" ON "audit_logs" USING btree ("target_user_id","id" desc);--> statement-breakpoint
CREATE INDEX "idx_audit_logs_actor_cursor" ON "audit_logs" USING btree ("actor_user_id","id" desc);--> statement-breakpoint
CREATE INDEX "idx_audit_logs_action_time" ON "audit_logs" USING btree ("action","created_at" desc);--> statement-breakpoint
CREATE INDEX "idx_audit_logs_created_brin" ON "audit_logs" USING brin ("created_at");