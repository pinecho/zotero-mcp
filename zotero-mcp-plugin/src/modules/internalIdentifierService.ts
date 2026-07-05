import { formatItem } from "./itemFormatter";

declare let ztoolkit: ZToolkit;

interface IdentifierLookupArgs {
  identifier: string;
}

interface IdentifierAddArgs extends IdentifierLookupArgs {
  libraryID?: number;
  collectionKeys?: string[];
  saveAttachments?: boolean;
}

interface TranslateRunOptions {
  libraryID: number | false;
  collectionIDs?: number[];
  saveAttachments: boolean;
}

interface TranslateRunResult {
  items: any[];
  errors: Array<{ identifier: any; error: string }>;
}

export class InternalIdentifierService {
  static async lookupIdentifier(args: IdentifierLookupArgs): Promise<any> {
    const input = this.normalizeIdentifier(args?.identifier);
    const identifiers = this.extractIdentifiers(input);
    const result = await this.translateIdentifiers(identifiers, {
      libraryID: false,
      saveAttachments: false,
    });

    if (result.items.length === 0) {
      throw new Error(this.buildNoResultsMessage(input, result.errors));
    }

    const items = [];
    for (const item of result.items) {
      items.push(await this.formatLookupItem(item));
    }

    return {
      success: true,
      provider: "zotero-internal",
      identifier: input,
      identifiers,
      total: items.length,
      items,
      errors: result.errors,
      metadata: {
        extractedAt: new Date().toISOString(),
        message: `Resolved ${items.length} item(s) using Zotero.Translate.Search`,
      },
    };
  }

  static async addItemByIdentifier(args: IdentifierAddArgs): Promise<any> {
    const input = this.normalizeIdentifier(args?.identifier);
    const identifiers = this.extractIdentifiers(input);
    const libraryID = this.resolveLibraryID(args?.libraryID);
    const collectionIDs = await this.resolveCollectionIDs(
      libraryID,
      args?.collectionKeys,
    );
    const result = await this.translateIdentifiers(identifiers, {
      libraryID,
      collectionIDs,
      saveAttachments: args?.saveAttachments === true,
    });

    if (result.items.length === 0) {
      throw new Error(this.buildNoResultsMessage(input, result.errors));
    }

    const items = [];
    for (const item of result.items) {
      items.push(await this.formatSavedItem(item));
    }

    return {
      success: true,
      provider: "zotero-internal",
      identifier: input,
      identifiers,
      data: {
        libraryID,
        itemCount: items.length,
        items,
      },
      errors: result.errors,
      metadata: {
        extractedAt: new Date().toISOString(),
        saveAttachments: args?.saveAttachments === true,
        message: `Created ${items.length} Zotero item(s) using Zotero.Translate.Search`,
      },
    };
  }

  private static normalizeIdentifier(identifier: unknown): string {
    if (typeof identifier !== "string" || !identifier.trim()) {
      throw new Error("identifier is required");
    }
    return identifier.trim();
  }

  private static extractIdentifiers(input: string): any[] {
    const identifiers = Zotero.Utilities.extractIdentifiers(input);
    if (!identifiers || identifiers.length === 0) {
      throw new Error(
        `No DOI, ISBN, PMID, or arXiv identifier found in: ${input}`,
      );
    }
    return this.groupPubMedIdentifiers(identifiers);
  }

  private static groupPubMedIdentifiers(identifiers: any[]): any[] {
    if (!identifiers.length || !identifiers[0].PMID) {
      return identifiers;
    }

    const chunkSize = 200;
    const grouped = [];
    for (let i = 0; i < identifiers.length; i += chunkSize) {
      grouped.push({
        PMID: identifiers
          .slice(i, i + chunkSize)
          .map((identifier) => identifier.PMID),
      });
    }
    return grouped;
  }

  private static async translateIdentifiers(
    identifiers: any[],
    options: TranslateRunOptions,
  ): Promise<TranslateRunResult> {
    const items = [];
    const errors: Array<{ identifier: any; error: string }> = [];

    for (const identifier of identifiers) {
      try {
        const translatedItems = await this.translateIdentifier(
          identifier,
          options,
        );
        items.push(...translatedItems);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ identifier, error: message });
        ztoolkit.log(
          `[InternalIdentifierService] Identifier lookup failed for ${JSON.stringify(identifier)}: ${message}`,
          "warn",
        );
      }
    }

    return { items, errors };
  }

  private static async translateIdentifier(
    identifier: any,
    options: TranslateRunOptions,
  ): Promise<any[]> {
    const translate = new (Zotero.Translate as any).Search();
    translate.setIdentifier(identifier);

    const translators = await translate.getTranslators();
    if (!translators || translators.length === 0) {
      throw new Error(
        `No translators available for identifier: ${JSON.stringify(identifier)}`,
      );
    }

    translate.setTranslator(translators);

    return await translate.translate({
      libraryID: options.libraryID,
      collections:
        options.collectionIDs && options.collectionIDs.length > 0
          ? options.collectionIDs
          : undefined,
      saveAttachments: options.saveAttachments,
    });
  }

  private static resolveLibraryID(rawLibraryID: unknown): number {
    if (
      rawLibraryID === undefined ||
      rawLibraryID === null ||
      rawLibraryID === ""
    ) {
      return Zotero.Libraries.userLibraryID;
    }

    const libraryID = Number(rawLibraryID);
    if (!Number.isInteger(libraryID) || !Number.isFinite(libraryID)) {
      throw new Error("libraryID must be an integer");
    }
    if (!Zotero.Libraries.exists(libraryID)) {
      throw new Error(`Invalid libraryID: ${libraryID}`);
    }
    return libraryID;
  }

  private static async resolveCollectionIDs(
    libraryID: number,
    collectionKeys?: string[],
  ): Promise<number[]> {
    if (!collectionKeys || collectionKeys.length === 0) {
      return [];
    }

    const collectionIDs = [];
    for (const collectionKey of collectionKeys) {
      if (typeof collectionKey !== "string" || !collectionKey.trim()) {
        throw new Error("collectionKeys must contain non-empty strings");
      }

      const collection = await Zotero.Collections.getByLibraryAndKeyAsync(
        libraryID,
        collectionKey.trim(),
      );
      if (!collection) {
        throw new Error(
          `Collection not found in library ${libraryID}: ${collectionKey}`,
        );
      }
      collectionIDs.push(collection.id);
    }

    return collectionIDs;
  }

  private static async formatLookupItem(item: any): Promise<any> {
    if (this.isZoteroItem(item)) {
      return await this.formatSavedItem(item);
    }

    return this.clone(item);
  }

  private static async formatSavedItem(item: Zotero.Item): Promise<any> {
    const itemType = this.getItemTypeName(item);

    if (item.isRegularItem && item.isRegularItem()) {
      const formatted = await formatItem(item);
      if (!formatted.itemType) {
        formatted.itemType = itemType;
      }
      return formatted;
    }

    return {
      key: item.key,
      itemType,
      title: item.getField("title") || "",
      zoteroUrl: `zotero://select/library/items/${item.key}`,
    };
  }

  private static getItemTypeName(item: Zotero.Item): string {
    if ((item as any).itemType) {
      return String((item as any).itemType);
    }

    try {
      return Zotero.ItemTypes.getName(item.itemTypeID) || "";
    } catch {
      return "";
    }
  }

  private static isZoteroItem(item: any): item is Zotero.Item {
    return (
      !!item &&
      typeof item.getField === "function" &&
      typeof item.saveTx === "function"
    );
  }

  private static clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value));
  }

  private static buildNoResultsMessage(
    input: string,
    errors: Array<{ identifier: any; error: string }>,
  ): string {
    if (!errors.length) {
      return `No items found for identifier: ${input}`;
    }

    return `No items found for identifier: ${input}. Last error: ${errors[errors.length - 1].error}`;
  }
}
