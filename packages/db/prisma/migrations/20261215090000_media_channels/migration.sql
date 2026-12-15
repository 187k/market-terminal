-- Media page: public Telegram channels in two sections (crypto, news), edited on the page.

-- CreateTable
CREATE TABLE "media_channels" (
    "id" SERIAL NOT NULL,
    "username" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "media_channels_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "media_channels_username_key" ON "media_channels"("username");

-- CreateIndex
CREATE INDEX "media_channels_section_position_idx" ON "media_channels"("section", "position");

-- The starting list; add, remove and move channels on the Media page.
INSERT INTO "media_channels" ("username", "section", "position") VALUES
    ('investcoin_free', 'crypto', 0),
    ('whitelist1', 'crypto', 1),
    ('drops_daily', 'crypto', 2),
    ('if_market_news', 'news', 0),
    ('daycapital3', 'news', 1),
    ('BIoomberg', 'news', 2);
