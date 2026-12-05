-- Additive: all existing coupons retain their behavior (NULL campaign metadata).
ALTER TABLE `coupons`
 ADD COLUMN `startsAt` TIMESTAMP NULL,
 ADD COLUMN `campaignMonth` CHAR(7) NULL,
 ADD COLUMN `campaignPlanHash` CHAR(64) NULL,
 ADD COLUMN `campaignReceipt` TEXT NULL,
 ADD COLUMN `campaignCreatedByAdminId` INT NULL,
 ADD UNIQUE INDEX `coupons_campaign_month_owner_uq` (`campaignMonth`,`ownerUserId`),
 ADD INDEX `coupons_campaign_plan_idx` (`campaignPlanHash`);
