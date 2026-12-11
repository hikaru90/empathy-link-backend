CREATE TABLE "couple_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"couple_id" uuid NOT NULL,
	"type" text NOT NULL,
	"actor_user_id" text NOT NULL,
	"payload" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "couple_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"couple_id" uuid NOT NULL,
	"code" text NOT NULL,
	"created_by" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"accepted_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "couple_invites_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "couple_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"couple_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'partner_a' NOT NULL,
	"joined_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "couple_members_user_unique" UNIQUE("user_id"),
	CONSTRAINT "couple_members_couple_user_unique" UNIQUE("couple_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "couple_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"couple_id" uuid NOT NULL,
	"type" text NOT NULL,
	"phase" text DEFAULT 'created' NOT NULL,
	"state" jsonb,
	"created_by" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "couples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "people" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"canonical_name" text NOT NULL,
	"aliases" text[],
	"relationship_type" text DEFAULT 'other' NOT NULL,
	"context" text,
	"status" text DEFAULT 'active' NOT NULL,
	"embedding" vector(768),
	"created" timestamp DEFAULT now() NOT NULL,
	"updated" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "couple_events" ADD CONSTRAINT "couple_events_couple_id_couples_id_fk" FOREIGN KEY ("couple_id") REFERENCES "public"."couples"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "couple_invites" ADD CONSTRAINT "couple_invites_couple_id_couples_id_fk" FOREIGN KEY ("couple_id") REFERENCES "public"."couples"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "couple_members" ADD CONSTRAINT "couple_members_couple_id_couples_id_fk" FOREIGN KEY ("couple_id") REFERENCES "public"."couples"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "couple_members" ADD CONSTRAINT "couple_members_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "couple_sessions" ADD CONSTRAINT "couple_sessions_couple_id_couples_id_fk" FOREIGN KEY ("couple_id") REFERENCES "public"."couples"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "couple_events_couple_idx" ON "couple_events" USING btree ("couple_id" uuid_ops);--> statement-breakpoint
CREATE INDEX "couple_invites_couple_idx" ON "couple_invites" USING btree ("couple_id" uuid_ops);--> statement-breakpoint
CREATE INDEX "couple_members_couple_idx" ON "couple_members" USING btree ("couple_id" uuid_ops);--> statement-breakpoint
CREATE INDEX "couple_sessions_couple_idx" ON "couple_sessions" USING btree ("couple_id" uuid_ops);--> statement-breakpoint
CREATE INDEX "people_user_idx" ON "people" USING btree ("user_id" text_ops);--> statement-breakpoint
CREATE INDEX "people_embedding_idx" ON "people" USING hnsw ("embedding" vector_cosine_ops);