-- Preserve existing invitations and decisions; new requests have no inviting administrator.
ALTER TABLE `authorRegistrations` MODIFY COLUMN `invitedByAdminId` INT NULL;
