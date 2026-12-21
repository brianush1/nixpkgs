# Build each signed release with the same NixOS patches and dependencies as the launcher.
{
  nixpkgs,
  system,
  version,
  url,
  hash,
  name,
}:
let
  pkgs = import (/. + nixpkgs) {
    inherit system;
    config.allowUnfree = true;
  };
in
pkgs."@pname@".override {
  updateOnLaunch = false;
  "@sourceArg@" = {
    inherit
      version
      url
      hash
      name
      ;
  };
}
