import 'dotenv/config';

// eslint-disable-next-line @nx/enforce-module-boundaries -- the better-auth CLI loads this root file, which no Nx project owns (#1321)
import { authFactory } from '../libs/api/auth/src/lib/auth-factory';

import { databasePoolConfig, PrismaClient } from '@bge/database';
import { PrismaPg } from '@prisma/adapter-pg';
import assert from 'node:assert';
import console from 'node:console';
import process from 'node:process';

assert(process.env.BETTER_AUTH_SECRET, 'BETTER_AUTH_SECRET is not set');
assert(process.env.BETTER_AUTH_URL, 'BETTER_AUTH_URL is not set');
assert(process.env.DATABASE_URL, 'DATABASE_URL is not set');

process.env.USE_EMAIL_PASSWORD_AUTH = 'true';

const prisma = new PrismaClient({
  adapter: new PrismaPg(databasePoolConfig(process.env.DATABASE_URL)),
});

export const auth = authFactory(prisma);
console.log('BetterAuth initialized', auth);
