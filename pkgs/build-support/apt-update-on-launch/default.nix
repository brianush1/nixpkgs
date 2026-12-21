{
  lib,
  stdenv,
  path,
  python3,
  curl,
  gnupg,
  nix,
  replaceVars,
  symlinkJoin,
  dpkg,
}:

{
  package,
  src,
  displayName,
  repo,
  sourceArg,
  extractKey,
  detachedSignature ? false,
  passthru ? { },
}:

let
  inherit (package) pname version;
  launcher = replaceVars ./launch.py {
    inherit
      pname
      version
      displayName
      repo
      ;
    releaseFile = if detachedSignature then "Release" else "InRelease";
    python = lib.getExe python3;
    curl = lib.getExe curl;
    bundled = package;
    arch = if stdenv.hostPlatform.isAarch64 then "arm64" else "amd64";
    inherit (stdenv.hostPlatform) system;
    nixBuild = "${nix}/bin/nix-build";
    gpgv = "${gnupg}/bin/gpgv";
    releaseExpr = replaceVars ./release.nix { inherit pname sourceArg; };
    nixpkgs = "${lib.cleanSource path}";
  };
in
symlinkJoin {
  inherit pname version passthru;
  name = "${pname}-${version}";
  inherit (package) meta;
  paths = [ package ];
  nativeBuildInputs = [ dpkg ];
  postBuild = ''
    # Extract only the public key from the hash-pinned installer. Never run postinst.
    mkdir -p "$out/libexec"
    dpkg-deb --ctrl-tarfile "${src}" | tar -xO ./postinst | (
      ${extractKey}
    ) > "$out/libexec/${pname}-keyring.gpg"
    test -s "$out/libexec/${pname}-keyring.gpg"
    rm "$out/bin/${pname}"
    install -m755 ${launcher} "$out/bin/${pname}"
  '';
}
