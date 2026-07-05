import { formatItem } from "./itemFormatter";

declare let ztoolkit: ZToolkit;

interface TranslationServerLookupArgs {
  identifier: string;
  translationServerUrl?: string;
}

interface TranslationServerAddArgs extends TranslationServerLookupArgs {
  libraryID?: number;
  collectionKeys?: string[];
  saveAttachments?: boolean;
}

interface TranslationServerItem {
  itemType?: string;
  title?: string;
  creators?: any[];
  attachments?: any[];
  [key: string]: any;
}

const DEFAULT_TRANSLATION_SERVER_URL = "http://127.0.0.1:1969";
const DEFAULT_TIMEOUT_MS = 30_000;

export class TranslationServerIdentifierService {
  static async lookupIdentifier(
    args: TranslationServerLookupArgs,
  ): Promise<any> {
    const identifier = this.normalizeIdentifier(args?.identifier);
    const translationServerUrl = this.normalizeTranslationServerUrl(
      args?.translationServerUrl,
    );
    const items = await this.fetchItems(identifier, translationServerUrl);

    return {
      success: true,
      provider: "translation-server",
      identifier,
      translationServerUrl,
      total: items.length,
      items,
      metadata: {
        extractedAt: new Date().toISOString(),
        message: `Resolved ${items.length} item(s) from identifier using translation-server`,
      },
    };
  }

  static async addItemByIdentifier(
    args: TranslationServerAddArgs,
  ): Promise<any> {
    const identifier = this.normalizeIdentifier(args?.identifier);
    const libraryID = this.resolveLibraryID(args?.libraryID);
    const translationServerUrl = this.normalizeTranslationServerUrl(
      args?.translationServerUrl,
    );
    const sourceItems = await this.fetchItems(identifier, translationServerUrl);

    if (sourceItems.length === 0) {
      throw new Error(
        `translation-server returned no items for identifier: ${identifier}`,
      );
    }

    const collectionIDs = await this.resolveCollectionIDs(
      libraryID,
      args?.collectionKeys,
    );
    const savedItems = await this.saveTranslatedItems({
      libraryID,
      collectionIDs,
      sourceItems,
      saveAttachments: args?.saveAttachments === true,
    });
    const formattedItems = [];

    for (const item of savedItems) {
      formattedItems.push(await this.formatSavedItem(item));
    }

    return {
      success: savedItems.length > 0,
      provider: "translation-server",
      identifier,
      translationServerUrl,
      data: {
        libraryID,
        itemCount: savedItems.length,
        items: formattedItems,
      },
      metadata: {
        extractedAt: new Date().toISOString(),
        saveAttachments: args?.saveAttachments === true,
        sourceItemCount: sourceItems.length,
        message: `Created ${savedItems.length} Zotero item(s) from identifier using translation-server`,
      },
    };
  }

  private static normalizeIdentifier(identifier: unknown): string {
    if (typeof identifier !== "string" || !identifier.trim()) {
      throw new Error("identifier is required");
    }
    return identifier.trim();
  }

  private static normalizeTranslationServerUrl(url?: string): string {
    let normalized = (url || DEFAULT_TRANSLATION_SERVER_URL).trim();
    if (!normalized) {
      normalized = DEFAULT_TRANSLATION_SERVER_URL;
    }
    return normalized.replace(/\/+$/, "");
  }

  private static getSearchUrl(translationServerUrl: string): string {
    if (translationServerUrl.endsWith("/search")) {
      return translationServerUrl;
    }
    return `${translationServerUrl}/search`;
  }

  private static async fetchItems(
    identifier: string,
    translationServerUrl: string,
  ): Promise<TranslationServerItem[]> {
    const searchUrl = this.getSearchUrl(translationServerUrl);

    ztoolkit.log(
      `[TranslationServerIdentifierService] Looking up identifier via ${searchUrl}`,
    );

    let response: any;
    try {
      response = await Zotero.HTTP.request("POST", searchUrl, {
        headers: {
          "Content-Type": "text/plain",
        },
        body: identifier,
        responseType: "json",
        timeout: DEFAULT_TIMEOUT_MS,
        successCodes: false,
      } as any);
    } catch (error) {
      throw new Error(
        `Failed to reach translation-server at ${searchUrl}: ${error}`,
      );
    }

    if (response.status < 200 || response.status >= 300) {
      const body = this.stringifyResponseBody(response);
      throw new Error(
        `translation-server returned HTTP ${response.status}${body ? `: ${body}` : ""}`,
      );
    }

    const items = response.response;
    if (!Array.isArray(items)) {
      throw new Error(
        "translation-server returned an unexpected response; expected an array of items",
      );
    }

    return items;
  }

  private static stringifyResponseBody(response: any): string {
    try {
      if (typeof response.response === "string") {
        return response.response;
      }
      if (response.response) {
        return JSON.stringify(response.response);
      }
      return response.responseText || "";
    } catch {
      return response.responseText || "";
    }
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

  private static async saveTranslatedItems(options: {
    libraryID: number;
    collectionIDs: number[];
    sourceItems: TranslationServerItem[];
    saveAttachments: boolean;
  }): Promise<Zotero.Item[]> {
    const itemSaverClass = (Zotero.Translate as any).ItemSaver;
    if (!itemSaverClass) {
      throw new Error("Zotero.Translate.ItemSaver is not available");
    }

    const attachmentMode = options.saveAttachments
      ? itemSaverClass.ATTACHMENT_MODE_DOWNLOAD
      : itemSaverClass.ATTACHMENT_MODE_IGNORE;
    const itemSaver = new itemSaverClass({
      libraryID: options.libraryID,
      collections:
        options.collectionIDs.length > 0 ? options.collectionIDs : false,
      attachmentMode,
    });
    const itemsToSave = this.cloneItems(options.sourceItems);

    return await itemSaver.saveItems(
      itemsToSave,
      (attachment: any, progress: number | false, error?: Error) => {
        if (error || progress === false) {
          ztoolkit.log(
            `[TranslationServerIdentifierService] Attachment save failed: ${attachment?.title || attachment?.url || "unknown"} ${error || ""}`,
            "warn",
          );
        }
      },
    );
  }

  private static cloneItems(
    items: TranslationServerItem[],
  ): TranslationServerItem[] {
    return JSON.parse(JSON.stringify(items));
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
}
