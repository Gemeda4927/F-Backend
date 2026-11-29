CREATE TYPE "ContentLanguage" AS ENUM ('EN', 'OM', 'AM');

ALTER TABLE "users"
  ADD COLUMN "preferred_language" "ContentLanguage" NOT NULL DEFAULT 'EN';

ALTER TABLE "chapters"
  ADD COLUMN "description" TEXT NOT NULL DEFAULT '';

CREATE TABLE "chapter_translations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "chapter_id" UUID NOT NULL,
  "language" "ContentLanguage" NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "status" "LessonStatus" NOT NULL DEFAULT 'DRAFT',
  "editor_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "chapter_translations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "chapter_translations_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "chapters"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "chapter_translations_editor_id_fkey" FOREIGN KEY ("editor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "lesson_translations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "lesson_id" UUID NOT NULL,
  "language" "ContentLanguage" NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "content" TEXT NOT NULL DEFAULT '',
  "quiz" JSONB,
  "status" "LessonStatus" NOT NULL DEFAULT 'DRAFT',
  "editor_id" UUID,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "lesson_translations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "lesson_translations_lesson_id_fkey" FOREIGN KEY ("lesson_id") REFERENCES "lessons"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "lesson_translations_editor_id_fkey" FOREIGN KEY ("editor_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "chapter_translations_chapter_id_language_key" ON "chapter_translations"("chapter_id", "language");
CREATE INDEX "chapter_translations_language_status_idx" ON "chapter_translations"("language", "status");
CREATE UNIQUE INDEX "lesson_translations_lesson_id_language_key" ON "lesson_translations"("lesson_id", "language");
CREATE INDEX "lesson_translations_language_status_idx" ON "lesson_translations"("language", "status");

INSERT INTO "chapter_translations" ("chapter_id", "language", "title", "description", "status")
SELECT "id", 'EN', "title", "description", 'PUBLISHED' FROM "chapters"
ON CONFLICT ("chapter_id", "language") DO NOTHING;

INSERT INTO "lesson_translations" ("lesson_id", "language", "title", "content", "quiz", "status")
SELECT "id", 'EN', "title", "content", "quiz", "status" FROM "lessons"
ON CONFLICT ("lesson_id", "language") DO NOTHING;
