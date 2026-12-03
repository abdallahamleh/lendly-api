import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const mockCreateIfNotExists = vi.fn();
const mockUploadData = vi.fn();
const mockDeleteIfExists = vi.fn();
const mockGetBlockBlobClient = vi.fn(() => ({
  url: "https://fakeaccount.blob.core.windows.net/item-photos/fake-blob-name",
  uploadData: mockUploadData,
  deleteIfExists: mockDeleteIfExists,
}));

vi.mock("@azure/storage-blob", () => {
  return {
    BlobServiceClient: {
      fromConnectionString: vi.fn().mockImplementation(function () {
        return {
          getContainerClient: vi.fn(() => ({
            createIfNotExists: mockCreateIfNotExists,
            getBlockBlobClient: mockGetBlockBlobClient,
          })),
        };
      }),
    },
  };
});

import { AzureBlobStorage, LocalFileStorage } from "./photo-storage.js";

describe("AzureBlobStorage", () => {
  beforeEach(() => {
    mockCreateIfNotExists.mockReset().mockResolvedValue(undefined);
    mockUploadData.mockReset().mockResolvedValue(undefined);
    mockDeleteIfExists.mockReset().mockResolvedValue(undefined);
  });

  it("uploads a photo and returns the blob's URL", async () => {
    const storage = new AzureBlobStorage();
    const url = await storage.uploadPhoto(Buffer.from("fake-bytes"), "image/jpeg");

    expect(mockCreateIfNotExists).toHaveBeenCalledWith({ access: "blob" });
    expect(mockUploadData).toHaveBeenCalledWith(Buffer.from("fake-bytes"), {
      blobHTTPHeaders: { blobContentType: "image/jpeg" },
    });
    expect(url).toBe("https://fakeaccount.blob.core.windows.net/item-photos/fake-blob-name");
  });

  it("deletes a photo by its blob name parsed from the URL", async () => {
    const storage = new AzureBlobStorage();
    await storage.deletePhoto("https://fakeaccount.blob.core.windows.net/item-photos/some-blob-id");

    expect(mockGetBlockBlobClient).toHaveBeenCalledWith("some-blob-id");
    expect(mockDeleteIfExists).toHaveBeenCalled();
  });

  it("wraps container-creation failures in a clearer error message", async () => {
    mockCreateIfNotExists.mockReset().mockRejectedValue(new Error("PublicAccessNotPermitted"));
    const storage = new AzureBlobStorage();

    await expect(storage.uploadPhoto(Buffer.from("x"), "image/jpeg")).rejects.toThrow(/Allow Blob anonymous access/);
  });
});

describe("LocalFileStorage", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), "lendly-photo-test-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("writes the file to disk and returns an http:// URL ending in the right extension", async () => {
    const storage = new LocalFileStorage(tempDir, 3000);
    const url = await storage.uploadPhoto(Buffer.from("fake-bytes"), "image/png");

    expect(url).toMatch(/^http:\/\/localhost:3000\/uploads\/[a-f0-9-]+\.png$/);

    const filename = url.split("/").pop()!;
    const written = await readFile(path.join(tempDir, filename));
    expect(written.toString()).toBe("fake-bytes");
  });

  it("deletes the file from disk", async () => {
    const storage = new LocalFileStorage(tempDir, 3000);
    const url = await storage.uploadPhoto(Buffer.from("fake-bytes"), "image/jpeg");

    await storage.deletePhoto(url);

    const filename = url.split("/").pop()!;
    await expect(readFile(path.join(tempDir, filename))).rejects.toThrow();
  });

  it("does not throw when deleting a URL whose file doesn't exist", async () => {
    const storage = new LocalFileStorage(tempDir, 3000);
    await expect(storage.deletePhoto("http://localhost:3000/uploads/nonexistent.jpg")).resolves.not.toThrow();
  });
});
