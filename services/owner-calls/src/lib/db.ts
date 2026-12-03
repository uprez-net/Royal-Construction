import type { Prisma, PrismaClient } from "@prisma/client";

/**
 * The database a domain function runs against: the client itself, or a
 * transaction. A function that opens its own transaction takes
 * `TransactionalDomainDb`, which a caller already inside one cannot satisfy.
 * The same split as the app's lib/domain/db.ts.
 */
export type DomainDb = Prisma.TransactionClient | PrismaClient;

export type TransactionalDomainDb = PrismaClient;
