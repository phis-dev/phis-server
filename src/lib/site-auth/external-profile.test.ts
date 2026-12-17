import { describe, expect, it } from "vitest";

import {
  fillEmptyNames,
  namesFromGraphMe,
  parseAppleUserParameter,
  profileFromGithubUser,
  profileFromOidcClaims,
  scopesIncludeGraphUserRead,
} from "./external-profile";

describe("what a provider's profile maps to", () => {
  it("takes Google's given and family name and picture", () => {
    const profile = profileFromOidcClaims({
      providerKey: "google",
      claims: { given_name: " Ada ", family_name: "Lovelace", picture: "https://lh3.googleusercontent.com/a/x" },
    });
    expect(profile).toMatchObject({
      firstName: "Ada", lastName: "Lovelace", displayName: null, pictureUrl: "https://lh3.googleusercontent.com/a/x",
    });
  });

  it("refuses a picture address that is not https", () => {
    expect(profileFromOidcClaims({ providerKey: "google", claims: { picture: "http://example.test/a.png" } }).pictureUrl).toBeNull();
  });

  it("takes Microsoft's claims when the token has them and carries the Graph token only when given", () => {
    const withClaims = profileFromOidcClaims({
      providerKey: "microsoft", claims: { given_name: "Grace", family_name: "Hopper" }, graphAccessToken: null,
    });
    expect(withClaims).toMatchObject({ firstName: "Grace", lastName: "Hopper", graphAccessToken: null });
    const bare = profileFromOidcClaims({ providerKey: "microsoft", claims: { name: "Grace Hopper" }, graphAccessToken: "t" });
    expect(bare).toMatchObject({ firstName: null, lastName: null, displayName: null, graphAccessToken: "t" });
  });

  it("never splits GitHub's single name: it is the display name", () => {
    const profile = profileFromGithubUser({ name: "Linus Torvalds", avatar_url: "https://avatars.githubusercontent.com/u/1" });
    expect(profile).toMatchObject({
      firstName: null, lastName: null, displayName: "Linus Torvalds",
      pictureUrl: "https://avatars.githubusercontent.com/u/1",
    });
  });

  it("takes Apple's name from the first callback only", () => {
    const name = parseAppleUserParameter(JSON.stringify({ name: { firstName: "Tim", lastName: "Cook" }, email: "x@y.z" }));
    expect(name).toEqual({ firstName: "Tim", lastName: "Cook" });
    expect(profileFromOidcClaims({ providerKey: "apple", claims: { email: "x@y.z" }, appleName: name }))
      .toMatchObject({ firstName: "Tim", lastName: "Cook" });
    expect(profileFromOidcClaims({ providerKey: "apple", claims: {}, appleName: null }).firstName).toBeNull();
    expect(parseAppleUserParameter("not json")).toBeNull();
    expect(parseAppleUserParameter(undefined)).toBeNull();
  });

  it("reads Graph's names and the User.Read scope", () => {
    expect(namesFromGraphMe({ givenName: "A", surname: "B" })).toEqual({ firstName: "A", lastName: "B" });
    expect(scopesIncludeGraphUserRead(["openid", "User.Read"])).toBe(true);
    expect(scopesIncludeGraphUserRead(["https://graph.microsoft.com/User.Read"])).toBe(true);
    expect(scopesIncludeGraphUserRead(["openid", "email", "profile"])).toBe(false);
  });
});

describe("filling only what is empty", () => {
  const profile = { firstName: "Ada", lastName: "Lovelace", displayName: null };

  it("fills both names of an empty profile", () => {
    expect(fillEmptyNames({ firstName: "", lastName: "", displayName: null }, profile))
      .toEqual({ firstName: "Ada", lastName: "Lovelace", displayName: null });
    expect(fillEmptyNames(null, profile)).toEqual({ firstName: "Ada", lastName: "Lovelace", displayName: null });
  });

  it("fills each field on its own and never overwrites a filled one", () => {
    expect(fillEmptyNames({ firstName: "Augusta", lastName: "", displayName: null }, profile))
      .toEqual({ firstName: "Augusta", lastName: "Lovelace", displayName: null });
    expect(fillEmptyNames({ firstName: "A", lastName: "B", displayName: null }, profile)).toBeNull();
  });

  it("fills GitHub's display name only while it is empty", () => {
    const github = { firstName: null, lastName: null, displayName: "Linus Torvalds" };
    expect(fillEmptyNames({ firstName: "", lastName: "", displayName: null }, github))
      .toEqual({ firstName: "", lastName: "", displayName: "Linus Torvalds" });
    expect(fillEmptyNames({ firstName: "", lastName: "", displayName: "Chosen" }, github)).toBeNull();
    expect(fillEmptyNames({ firstName: "Li", lastName: "Nus", displayName: null }, github))
      .toMatchObject({ firstName: "Li", lastName: "Nus" });
  });

  it("writes nothing for a provider that sent nothing", () => {
    expect(fillEmptyNames({ firstName: "", lastName: "", displayName: null }, { firstName: null, lastName: null, displayName: null })).toBeNull();
  });
});
