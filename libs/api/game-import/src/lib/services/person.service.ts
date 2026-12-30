import { DatabaseService, retryOnConflict } from '@bge/database';
import type { PersonData, PublisherData } from '@boardgamesempire/proto-gateway';
import { Injectable } from '@nestjs/common';

/**
 * Stores the artists, designers and publishers a DataGateway names.
 *
 * Persons are deduped by gateway link table (gatewayId + externalId) only.
 * If no link exists, a new canonical record is created.
 *
 * No pg_trgm fuzzy matching here: person names are too ambiguous across
 * platforms (e.g. "Antoine Bauza" and "A. Bauza" should NOT auto-merge).
 * First-importer-wins; enrichment jobs can fill remaining gaps later.
 *
 * Each is a lookup and then a write, so two imports that meet at one new person
 * both find nobody, and the database refuses the second write. That write is
 * run once more, and finds what the first one stored (#1576).
 */
@Injectable()
export class PersonUpsertService {
  constructor(private readonly db: DatabaseService) {}

  upsertArtist(data: PersonData, gatewayId: string): Promise<string> {
    return retryOnConflict(async () => {
      const link = await this.db.artistGatewayLink.findUnique({
        where: { gatewayId_externalId: { gatewayId, externalId: data.externalId } },
        select: { artistId: true },
      });

      if (link) {
        return link.artistId;
      }

      // A plain create, not connectOrCreate. An artist's name is not unique, so
      // connectOrCreate would move a link another import made since the lookup
      // to a second artist. This is refused instead.
      const artist = await this.db.artist.create({
        data: {
          name: data.name,
          gatewayLinks: { create: { gatewayId, externalId: data.externalId } },
        },
        select: { id: true },
      });

      return artist.id;
    });
  }

  async upsertDesigner(data: PersonData, gatewayId: string): Promise<string> {
    const designer = await retryOnConflict(() =>
      this.db.designer.upsert({
        where: { name: data.name },
        create: {
          name: data.name,
          gatewayLinks: this.gatewayLinkConnectOrCreate(gatewayId, data.externalId),
        },
        update: {
          gatewayLinks: this.gatewayLinkConnectOrCreate(gatewayId, data.externalId),
        },
        select: { id: true },
      }),
    );

    return designer.id;
  }

  async upsertPublisher(data: PublisherData, gatewayId: string): Promise<string> {
    const publisher = await retryOnConflict(() =>
      this.db.publisher.upsert({
        where: { name: data.name },
        create: {
          name: data.name,
          website: data.website ?? undefined,
          gatewayLinks: this.gatewayLinkConnectOrCreate(gatewayId, data.externalId),
        },
        update: {
          gatewayLinks: this.gatewayLinkConnectOrCreate(gatewayId, data.externalId),
        },
        select: { id: true },
      }),
    );

    return publisher.id;
  }

  private gatewayLinkConnectOrCreate(gatewayId: string, externalId: string) {
    return {
      connectOrCreate: {
        where: { gatewayId_externalId: { gatewayId, externalId } },
        create: { gatewayId, externalId },
      },
    };
  }
}
