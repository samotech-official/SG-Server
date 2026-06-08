-- AlterTable
ALTER TABLE "Messages" ADD COLUMN     "languageCode" TEXT;

-- AddForeignKey
ALTER TABLE "Messages" ADD CONSTRAINT "Messages_languageCode_fkey" FOREIGN KEY ("languageCode") REFERENCES "languages"("code") ON DELETE SET NULL ON UPDATE CASCADE;
