-- #2083: whether someone can register with an email address and a password, apart from every other way to register.
ALTER TABLE "system_settings" ADD COLUMN "allow_email_registration" BOOLEAN NOT NULL DEFAULT true;
