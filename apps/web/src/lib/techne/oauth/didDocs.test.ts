import { describe, expect, it } from "vitest";
import { didDocumentValidator } from "@atproto/oauth-client-node";
import { handleOf } from "../did";
import { didDocFetch, tidyDidDoc } from "./didDocs";

/** The production document that broke restores on 11-30 (T-482): Techne's PDS linked a second account. */
const DID = "did:plc:3hmy2v5fvvdh7vuujef5upvl";
const doc = (alsoKnownAs: unknown) => ({
  "@context": ["https://www.w3.org/ns/did/v1"],
  id: DID,
  alsoKnownAs,
  verificationMethod: [],
  service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.techne.town" }],
});
const linked = doc(["at://unforced.techne.town", "at://did:plc:z76n6adgrbfwowfuo55oft7q"]);

describe("DID documents the OAuth library can read", () => {
  it("the library's own schema refuses the linked document as it comes, and takes it tidied", () => {
    expect(didDocumentValidator.safeParse(linked).success).toBe(false);
    expect(didDocumentValidator.safeParse(tidyDidDoc(linked)).success).toBe(true);
    expect(tidyDidDoc(linked).alsoKnownAs).toEqual(["at://unforced.techne.town"]);
  });

  it("keeps handles and URLs in order, drops at://did: links and junk, leaves a normal document as it is", () => {
    const odd = doc(["at://did:web:x.example", "https://unforced.dev", 7, "not a uri", "at://Lee.Techne.Town"]);
    expect(tidyDidDoc(odd).alsoKnownAs).toEqual(["https://unforced.dev", "at://Lee.Techne.Town"]);
    const normal = doc(["at://unforced.techne.town"]);
    expect(tidyDidDoc(normal)).toBe(normal);
    // A document that isn't otherwise valid stays invalid: only alsoKnownAs is touched.
    const broken = { ...linked, service: "not a list" };
    expect(didDocumentValidator.safeParse(tidyDidDoc(broken)).success).toBe(false);
  });

  it("the fetch rewrites only a JSON answer that needs it", async () => {
    const answer = (body: unknown, status = 200) => async () => Response.json(body, { status });
    const tidied = await didDocFetch(answer(linked))("https://plc.directory/x");
    expect((await tidied.json()).alsoKnownAs).toEqual(["at://unforced.techne.town"]);
    expect(tidied.headers.get("content-type")).toMatch(/json/);
    const missing = await didDocFetch(answer({ message: "DID not registered" }, 404))("https://plc.directory/x");
    expect(missing.status).toBe(404);
  });

  it("this site's handle reading skips an at://did: link too", () => {
    expect(handleOf(doc(["at://did:plc:z76n6adgrbfwowfuo55oft7q", "at://Unforced.techne.town"]))).toBe("unforced.techne.town");
    expect(handleOf(doc(["at://did:plc:z76n6adgrbfwowfuo55oft7q"]))).toBeNull();
    expect(handleOf(linked)).toBe("unforced.techne.town");
  });
});
