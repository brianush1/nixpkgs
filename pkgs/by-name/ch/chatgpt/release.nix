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
pkgs.chatgpt.override {
  updateOnLaunch = false;
  chatgptSource = {
    inherit
      version
      url
      hash
      name
      ;
  };
}
