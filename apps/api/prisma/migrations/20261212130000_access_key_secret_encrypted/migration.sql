/*
  The secret of an access key is stored encrypted (AES-256-GCM), which is longer
  than the plain secret.

  - The column `secret` of the table `access_key` becomes TEXT (was VARCHAR(256)).

  Existing plain-text secrets are not converted: the app cannot read them and
  users add their keys again.
*/
-- AlterTable
ALTER TABLE "access_key" ALTER COLUMN "secret" SET DATA TYPE TEXT;
