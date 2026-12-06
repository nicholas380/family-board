import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A throwaway certificate hierarchy for testing Alexa request verification,
 * made with the openssl command line when the tests start:
 *
 *   Test Root CA -> Test Intermediate -> leaf for echo-api.amazon.com
 *
 * plus a leaf without the right domain, and a second, untrusted root with
 * its own leaf. Nothing here is real or saved in the repo.
 */
export interface TestPki {
  root: X509Certificate;
  /** Leaf + intermediate, as Amazon serves it. */
  chainPem: string;
  leafKey: string;
  wrongDomainChainPem: string;
  wrongDomainKey: string;
  untrustedChainPem: string;
  untrustedKey: string;
}

const CONFIG = `
[req]
distinguished_name = dn
prompt = no
[dn]
CN = unused
[ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
[leaf]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
subjectAltName = DNS:echo-api.amazon.com
[leaf_wrong_domain]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
subjectAltName = DNS:not-amazon.example.com
`;

export function makeTestPki(): TestPki {
  const dir = mkdtempSync(join(tmpdir(), "alexa-pki-"));
  const path = (name: string) => join(dir, name);
  const ssl = (...args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: "pipe" });
  writeFileSync(path("openssl.cnf"), CONFIG);

  const selfSigned = (name: string, cn: string) =>
    ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.pem`,
      "-days", "3650", "-subj", `/CN=${cn}`, "-config", "openssl.cnf", "-extensions", "ca", "-sha256");

  const issued = (name: string, cn: string, issuer: string, extensions: string) => {
    ssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`,
      "-subj", `/CN=${cn}`, "-config", "openssl.cnf");
    ssl("x509", "-req", "-in", `${name}.csr`, "-CA", `${issuer}.pem`, "-CAkey", `${issuer}.key`,
      "-CAcreateserial", "-out", `${name}.pem`, "-days", "3650", "-sha256",
      "-extfile", "openssl.cnf", "-extensions", extensions);
  };

  try {
    selfSigned("root", "Test Root CA");
    issued("intermediate", "Test Intermediate", "root", "ca");
    issued("leaf", "echo-api.amazon.com", "intermediate", "leaf");
    issued("wrong", "not-amazon.example.com", "intermediate", "leaf_wrong_domain");
    selfSigned("otherroot", "Untrusted Root CA");
    issued("otherleaf", "echo-api.amazon.com", "otherroot", "leaf");

    const read = (name: string) => readFileSync(path(name), "utf8");
    return {
      root: new X509Certificate(read("root.pem")),
      chainPem: read("leaf.pem") + read("intermediate.pem"),
      leafKey: read("leaf.key"),
      wrongDomainChainPem: read("wrong.pem") + read("intermediate.pem"),
      wrongDomainKey: read("wrong.key"),
      untrustedChainPem: read("otherleaf.pem"),
      untrustedKey: read("otherleaf.key"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
