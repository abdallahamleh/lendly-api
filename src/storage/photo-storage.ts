import { BlobServiceClient } from "@azure/storage-blob";
import { randomUUID } from "node:crypto";
import { writeFile, unlink, mkdir } from "node:fs/promises";
import path from "node:path";
import { env } from "../env.js";

export interface PhotoStorage {
  uploadPhoto(buffer: Buffer, contentType: string): Promise<string>;
  deletePhoto(url: string): Promise<void>;
}

export class AzureBlobStorage implements PhotoStorage {
  private containerEnsured = false;

  private getContainerClient() {
    const serviceClient = BlobServiceClient.fromConnectionString(env.AZURE_STORAGE_CONNECTION_STRING);
    return serviceClient.getContainerClient(env.AZURE_STORAGE_CONTAINER_NAME);
  }

  private async ensureContainer(): Promise<void> {
    if (this.containerEnsured) return;
    const containerClient = this.getContainerClient();
    try {
      await containerClient.createIfNotExists({ access: "blob" });
      this.containerEnsured = true;
    } catch (err) {
      throw new Error(
        "Failed to create/access the Azure Blob Storage container. If this is 'PublicAccessNotPermitted', " +
          "the storage account needs 'Allow Blob anonymous access' enabled (Azure Portal → Storage account → " +
          "Configuration), since listing photos must be publicly readable. Original error: " +
          String(err),
        { cause: err },
      );
    }
  }

  async uploadPhoto(buffer: Buffer, contentType: string): Promise<string> {
    await this.ensureContainer();
    const containerClient = this.getContainerClient();
    const blobName = randomUUID();
    const blockBlobClient = containerClient.getBlockBlobClient(blobName);
    await blockBlobClient.uploadData(buffer, { blobHTTPHeaders: { blobContentType: contentType } });
    return blockBlobClient.url;
  }

  async deletePhoto(url: string): Promise<void> {
    const containerClient = this.getContainerClient();
    const blobName = url.split("/").pop();
    if (!blobName) return;
    const blockBlobClient = containerClient.getBlockBlobClient(blobName);
    await blockBlobClient.deleteIfExists();
  }
}

const CONTENT_TYPE_EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export class LocalFileStorage implements PhotoStorage {
  constructor(
    private readonly uploadsDir: string,
    private readonly port: number,
  ) {}

  private async ensureDir(): Promise<void> {
    await mkdir(this.uploadsDir, { recursive: true });
  }

  async uploadPhoto(buffer: Buffer, contentType: string): Promise<string> {
    await this.ensureDir();
    const extension = CONTENT_TYPE_EXTENSIONS[contentType] ?? "bin";
    const filename = `${randomUUID()}.${extension}`;
    await writeFile(path.join(this.uploadsDir, filename), buffer);
    return `http://localhost:${this.port}/uploads/${filename}`;
  }

  async deletePhoto(url: string): Promise<void> {
    const filename = url.split("/").pop();
    if (!filename) return;
    await unlink(path.join(this.uploadsDir, filename)).catch(() => {});
  }
}

export function createDefaultPhotoStorage(): PhotoStorage {
  if (env.NODE_ENV === "production") {
    return new AzureBlobStorage();
  }
  return new LocalFileStorage(path.resolve(env.LOCAL_UPLOADS_DIR), env.PORT);
}
