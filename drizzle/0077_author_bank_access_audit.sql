-- Append an audit action without rewriting or removing existing action values.
ALTER TABLE `adminUserAuditLogs` MODIFY COLUMN `action` ENUM('update_name','update_role','delete_user','view_author_bank_account') NOT NULL;
