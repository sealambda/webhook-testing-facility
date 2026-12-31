{
  description = "Webhook Testing Facility: development shells and repository checks";

  inputs = {
    hub.url = "github:sealambda/.github";
    nixpkgs.follows = "hub/nixpkgs";
  };

  outputs =
    {
      self,
      nixpkgs,
      hub,
      ...
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
      treefmtFor = forAllSystems (pkgs: hub.lib.mkTreefmt pkgs [ ]);
    in
    {
      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          inputsFrom = [ hub.devShells.${pkgs.stdenv.hostPlatform.system}.base ];
          packages = [
            pkgs.nodejs_26
            # `packageManager` in package.json is the version of record: Cloudflare's build image
            # reads it, and pnpm switches itself to that version when this one differs.
            pkgs.pnpm_12
          ];
          WRANGLER_SEND_METRICS = "false";
        };
        docs = hub.devShells.${pkgs.stdenv.hostPlatform.system}.docs;
      });
      formatter = forAllSystems (
        pkgs: treefmtFor.${pkgs.stdenv.hostPlatform.system}.config.build.wrapper
      );
      checks = forAllSystems (pkgs: {
        formatting = treefmtFor.${pkgs.stdenv.hostPlatform.system}.config.build.check self;
        config-in-sync = hub.lib.mkConfigCheck pkgs self;
        docs = hub.lib.mkDocsCheck pkgs self;
      });
    };
}
