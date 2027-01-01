import sodium from "libsodium-wrappers";

/**
 * Seals a value for GitHub's secrets API (libsodium sealed box with the repo's public key), so
 * only GitHub can open it. The product's server relays the sealed text and never sees the value.
 */
export async function sealForGitHub(value: string, publicKeyBase64: string): Promise<string> {
  await sodium.ready;
  const key = sodium.from_base64(publicKeyBase64, sodium.base64_variants.ORIGINAL);
  if (key.length !== sodium.crypto_box_PUBLICKEYBYTES) throw new Error("The repository's public key is not a valid sealing key");
  const sealed = sodium.crypto_box_seal(sodium.from_string(value), key);
  return sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
}
