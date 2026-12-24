import { describe, expect, it } from "vitest";

import { editPhisAreaModules, mergePhisJsonPatch, patchPhisAreaNode } from "@phis/contracts/site-transfer";

describe("phis area modules and area set", () => {
  const config = {
    modules: {
      runtimeModules: ["@phis/ui/modules/auth", "@phis/support/modules/support"],
      seed: [{ moduleId: "@phis/support/modules/support", groups: [] }],
      authUiProviderModuleId: "@phis/ui/modules/auth",
    },
  };

  it("adds and removes Modules, taking a removed Module's seed and provider role with it", () => {
    const next = editPhisAreaModules(config, ["@phis/shop/modules/shop"], ["@phis/support/modules/support", "@phis/ui/modules/auth"]);
    expect(next.modules).toEqual({ runtimeModules: ["@phis/shop/modules/shop"], seed: [], authUiProviderModuleId: null });
    expect(() => editPhisAreaModules(config, ["@phis/ui/modules/auth"], [])).toThrow(/already runs/);
    expect(() => editPhisAreaModules(config, [], ["@phis/x/modules/y"])).toThrow(/does not run/);
    expect(() => editPhisAreaModules(config, ["not a module"], [])).toThrow(/not a Module id/);
  });

  it("merges a config patch into one node as RFC 7396 says", () => {
    expect(mergePhisJsonPatch({ a: 1, b: { c: 2, d: 3 } }, { a: null, b: { c: 4 }, e: [1] })).toEqual({ b: { c: 4, d: 3 }, e: [1] });
    const tree = { layoutNodes: [{ id: "n1", config: { padding: 4 } }], contentWidgets: [], overlays: [], regions: [{ rootLayoutNodeId: "n1", config: {} }] };
    const patched = patchPhisAreaNode(tree, "n1", { padding: 8 });
    expect(patched.layoutNodes).toEqual([{ id: "n1", config: { padding: 8 } }]);
    expect(patched.regions).toEqual(tree.regions);
    expect(patchPhisAreaNode(tree, "region:n1", { zIndex: 2 }).regions).toEqual([{ rootLayoutNodeId: "n1", config: { zIndex: 2 } }]);
    expect(() => patchPhisAreaNode(tree, "nope", {})).toThrow(/no node nope/);
  });
});
