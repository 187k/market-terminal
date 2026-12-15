-- Media page: sections (tabs) with subcategories; each channel belongs to one subcategory.
-- Replaces media_channels.section ("crypto" / "news") and adds the owner's channel list of
-- 2026-12-15. Channels already on the page keep their place: listed ones move to their new
-- subcategory, any others go to the first subcategory of their old section.
-- One transaction: the data steps can fail, and a half-applied migration must not remain.

BEGIN;

-- CreateTable
CREATE TABLE "media_sections" (
    "id" SERIAL NOT NULL,
    "title" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "media_sections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_categories" (
    "id" SERIAL NOT NULL,
    "sectionId" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "media_categories_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "media_sections_title_key" ON "media_sections"("title");

-- CreateIndex
CREATE INDEX "media_categories_sectionId_position_idx" ON "media_categories"("sectionId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "media_categories_sectionId_title_key" ON "media_categories"("sectionId", "title");

-- AddForeignKey
ALTER TABLE "media_categories" ADD CONSTRAINT "media_categories_sectionId_fkey" FOREIGN KEY ("sectionId") REFERENCES "media_sections"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Sections and subcategories
INSERT INTO "media_sections" ("title", "position") VALUES
    ('Cryptocurrency', 0),
    ('Russia news', 1),
    ('Indonesia news', 2);

INSERT INTO "media_categories" ("sectionId", "title", "position")
SELECT s."id", c."title", c."position"
FROM (VALUES
    ('Cryptocurrency', 'Global News', 0),
    ('Cryptocurrency', 'Influencers', 1),
    ('Cryptocurrency', 'Quotes', 2),
    ('Russia news', 'Russia news', 0),
    ('Russia news', 'Russia market', 1),
    ('Russia news', 'Russia Influencers', 2),
    ('Indonesia news', 'Indonesia news', 0)
) AS c("section", "title", "position")
JOIN "media_sections" s ON s."title" = c."section";

-- Channels: new column, filled before it becomes required; the old column is dropped below.
ALTER TABLE "media_channels" ADD COLUMN "categoryId" INTEGER,
ALTER COLUMN "section" DROP NOT NULL;

CREATE TEMP TABLE "media_seed" ("username" TEXT, "section" TEXT, "category" TEXT, "position" INTEGER);
INSERT INTO "media_seed" VALUES
    ('investcoin_free', 'Cryptocurrency', 'Global News', 0),
    ('crypton_off', 'Cryptocurrency', 'Global News', 1),
    ('kripta_ne_spit', 'Cryptocurrency', 'Global News', 2),
    ('ne_investor', 'Cryptocurrency', 'Global News', 3),
    ('CryptoEarnImp', 'Cryptocurrency', 'Global News', 4),
    ('drops_daily', 'Cryptocurrency', 'Global News', 5),
    ('whitelist1', 'Cryptocurrency', 'Global News', 6),
    ('cryptoskreps', 'Cryptocurrency', 'Global News', 7),
    ('idoresearch', 'Cryptocurrency', 'Global News', 8),
    ('OVRTKK', 'Cryptocurrency', 'Influencers', 0),
    ('jteam', 'Cryptocurrency', 'Influencers', 1),
    ('blacktaraxacum', 'Cryptocurrency', 'Influencers', 2),
    ('ProMintChannel', 'Cryptocurrency', 'Influencers', 3),
    ('ikigaimain', 'Cryptocurrency', 'Influencers', 4),
    ('whale_alert_io', 'Cryptocurrency', 'Quotes', 0),
    ('if_market_news', 'Russia news', 'Russia news', 0),
    ('bbcrussian', 'Russia news', 'Russia news', 1),
    ('BIoomberg', 'Russia news', 'Russia news', 2),
    ('marketPENA', 'Russia news', 'Russia market', 0),
    ('profit1', 'Russia news', 'Russia market', 1),
    ('daycapital3', 'Russia news', 'Russia market', 2),
    ('tuzov_invest', 'Russia news', 'Russia Influencers', 0),
    ('Idxtradingcomm', 'Indonesia news', 'Indonesia news', 0),
    ('nusantarum', 'Indonesia news', 'Indonesia news', 1);

-- Listed channels already on the page move to their subcategory.
UPDATE "media_channels" m
SET "categoryId" = c."id", "position" = seed."position"
FROM "media_seed" seed
JOIN "media_sections" s ON s."title" = seed."section"
JOIN "media_categories" c ON c."sectionId" = s."id" AND c."title" = seed."category"
WHERE lower(m."username") = lower(seed."username");

-- Listed channels not yet on the page are added.
INSERT INTO "media_channels" ("username", "categoryId", "position")
SELECT seed."username", c."id", seed."position"
FROM "media_seed" seed
JOIN "media_sections" s ON s."title" = seed."section"
JOIN "media_categories" c ON c."sectionId" = s."id" AND c."title" = seed."category"
WHERE NOT EXISTS (SELECT 1 FROM "media_channels" m WHERE lower(m."username") = lower(seed."username"));

-- Any other channel keeps its old section: after the listed ones in its first subcategory.
UPDATE "media_channels" m
SET "categoryId" = c."id", "position" = 100 + m."position"
FROM "media_categories" c
JOIN "media_sections" s ON s."id" = c."sectionId"
WHERE m."categoryId" IS NULL
  AND c."position" = 0
  AND s."title" = CASE WHEN m."section" = 'news' THEN 'Russia news' ELSE 'Cryptocurrency' END;

DROP TABLE "media_seed";

-- DropIndex
DROP INDEX "media_channels_section_position_idx";

-- AlterTable
ALTER TABLE "media_channels" DROP COLUMN "section",
ALTER COLUMN "categoryId" SET NOT NULL;

-- CreateIndex
CREATE INDEX "media_channels_categoryId_position_idx" ON "media_channels"("categoryId", "position");

-- AddForeignKey
ALTER TABLE "media_channels" ADD CONSTRAINT "media_channels_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "media_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

COMMIT;
