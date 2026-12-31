CREATE TYPE "public"."media_asset_kind" AS ENUM('image', 'video');--> statement-breakpoint
CREATE TYPE "public"."media_hls_status" AS ENUM('none', 'pending', 'processing', 'ready', 'failed');--> statement-breakpoint
CREATE TYPE "public"."media_job_status" AS ENUM('pending', 'processing', 'completed', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."media_job_type" AS ENUM('video_hls');--> statement-breakpoint
CREATE TYPE "public"."media_key_status" AS ENUM('active', 'revoked');--> statement-breakpoint
CREATE TABLE "media_api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bucket_id" uuid,
	"name" varchar(100) NOT NULL,
	"key_prefix" varchar(24) NOT NULL,
	"key_hash" varchar(64) NOT NULL,
	"webhook_secret_encrypted" text NOT NULL,
	"scopes" jsonb NOT NULL,
	"status" "media_key_status" DEFAULT 'active' NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "media_api_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
CREATE TABLE "media_assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bucket_id" uuid NOT NULL,
	"object_key" varchar(1024) NOT NULL,
	"kind" "media_asset_kind" NOT NULL,
	"source_size_bytes" bigint NOT NULL,
	"source_etag" varchar(128),
	"mime_detected" varchar(128),
	"width" integer,
	"height" integer,
	"duration_ms" integer,
	"derived_bucket" varchar(63) NOT NULL,
	"derived_prefix" varchar(512) NOT NULL,
	"derived_bytes" bigint DEFAULT 0 NOT NULL,
	"hls_status" "media_hls_status" DEFAULT 'none' NOT NULL,
	"hls_renditions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"webhook_url" text,
	"superseded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "chk_media_assets_source_size_pos" CHECK ("media_assets"."source_size_bytes" > 0),
	CONSTRAINT "chk_media_assets_derived_bytes_non_neg" CHECK ("media_assets"."derived_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "media_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"asset_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"bucket_id" uuid NOT NULL,
	"job_type" "media_job_type" DEFAULT 'video_hls' NOT NULL,
	"status" "media_job_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 3 NOT NULL,
	"last_error" text,
	"locked_by" varchar(128),
	"locked_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "allow_video_hls" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "max_video_transcode_bytes" bigint;--> statement-breakpoint
ALTER TABLE "plans" ADD COLUMN "max_video_duration_sec" integer;--> statement-breakpoint
ALTER TABLE "buckets" ADD COLUMN "auto_transcode_video" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "buckets" ADD COLUMN "upload_cors_origins" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "buckets" ADD COLUMN "cdn_cors_origins" jsonb DEFAULT '["*"]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "buckets" ADD COLUMN "cdn_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "media_api_keys" ADD CONSTRAINT "media_api_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_api_keys" ADD CONSTRAINT "media_api_keys_bucket_id_buckets_id_fk" FOREIGN KEY ("bucket_id") REFERENCES "public"."buckets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_assets" ADD CONSTRAINT "media_assets_bucket_id_buckets_id_fk" FOREIGN KEY ("bucket_id") REFERENCES "public"."buckets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_jobs" ADD CONSTRAINT "media_jobs_asset_id_media_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."media_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_jobs" ADD CONSTRAINT "media_jobs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "media_jobs" ADD CONSTRAINT "media_jobs_bucket_id_buckets_id_fk" FOREIGN KEY ("bucket_id") REFERENCES "public"."buckets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_media_assets_bucket_key_deleted" ON "media_assets" USING btree ("bucket_id","object_key","deleted_at");--> statement-breakpoint
CREATE INDEX "idx_media_assets_user_deleted" ON "media_assets" USING btree ("user_id","deleted_at");--> statement-breakpoint
CREATE INDEX "idx_media_jobs_status_locked" ON "media_jobs" USING btree ("status","locked_at");--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "chk_plans_max_video_transcode_pos" CHECK ("plans"."max_video_transcode_bytes" IS NULL OR "plans"."max_video_transcode_bytes" > 0);--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "chk_plans_max_video_duration_pos" CHECK ("plans"."max_video_duration_sec" IS NULL OR "plans"."max_video_duration_sec" > 0);