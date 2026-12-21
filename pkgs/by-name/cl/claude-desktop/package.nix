{
  lib,
  stdenv,
  fetchurl,
  runCommand,
  dpkg,
  buildFHSEnv,
  writeShellScript,
  addDriverRunpath,
  OVMF,
  gnupg,
  wrapWithAptUpdates,
  claudeSource ? null,
  updateOnLaunch ? true,
}:

let
  pname = "claude-desktop";
  repo = "https://downloads.claude.ai/claude-desktop/apt/stable";
  arch = if stdenv.hostPlatform.isAarch64 then "arm64" else "amd64";
  source =
    if claudeSource != null then
      claudeSource
    else
      rec {
        version = "19.39161.7";
        url = "${repo}/pool/main/c/${pname}/${pname}_${version}_${arch}.deb";
        hash =
          {
            amd64 = "sha256-4W42fbkU4pdvYxxobY+usFcvwfeDgtEPM1Jog3MMbbo=";
            arm64 = "sha256-a8hj212gZk/rOBHifQSpr+auYX0+11FrCS13O8fUSsc=";
          }
          .${arch};
      };
  inherit (source) version;
  src = fetchurl { inherit (source) url hash; };

  # Keep Electron and its resources together. Drop the setuid bit on
  # chrome-sandbox and use Chromium's normal user namespace sandbox.
  app = runCommand "${pname}-unwrapped-${version}" { nativeBuildInputs = [ dpkg ]; } ''
    mkdir -p "$out"
    dpkg-deb --fsys-tarfile ${src} | tar -x --no-same-owner --no-same-permissions \
      -C "$out" --strip-components=2 ./usr
    test -x "$out/bin/claude-desktop"
  '';

  # Cowork looks for firmware and a writable VARS template side by side.
  firmware = runCommand "claude-desktop-firmware" { } (
    let
      prefix = if stdenv.hostPlatform.isAarch64 then "AAVMF" else "OVMF";
    in
    ''
      mkdir -p "$out/share/${prefix}"
      for file in ${prefix}_CODE.fd ${prefix}_VARS.fd; do
        test -f "${OVMF.fd}/FV/$file"
        ln -s "${OVMF.fd}/FV/$file" "$out/share/${prefix}/$file"
      done
    ''
    + lib.optionalString stdenv.hostPlatform.isx86_64 ''
      ln -s OVMF_CODE.fd "$out/share/OVMF/OVMF_CODE_4M.fd"
      ln -s OVMF_VARS.fd "$out/share/OVMF/OVMF_VARS_4M.fd"
    ''
  );

  desktop = buildFHSEnv {
    inherit pname version;
    targetPkgs =
      pkgs: with pkgs; [
        app
        alsa-lib
        at-spi2-atk
        at-spi2-core
        atk
        cairo
        cups
        dbus
        expat
        glib
        gtk3
        libGL
        libayatana-appindicator
        libcap_ng
        libdrm
        libgbm
        libnotify
        libpulseaudio
        libseccomp
        libsecret
        libuuid
        libx11
        libxcb
        libxcomposite
        libxdamage
        libxext
        libxfixes
        libxkbcommon
        libxrandr
        libxtst
        nspr
        nss
        pango
        pciutils
        pipewire
        procps
        systemd
        wayland
        xdg-utils

        # Cowork and MCP servers use these inside the FHS environment.
        bubblewrap
        docker
        docker-compose
        firmware
        nodejs
        openssl
        qemu_kvm
        uv
        virtiofsd
      ];

    runScript = writeShellScript "claude-desktop-start" ''
      export VK_ADD_DRIVER_FILES="${addDriverRunpath.driverLink}/share/vulkan/icd.d''${VK_ADD_DRIVER_FILES:+:$VK_ADD_DRIVER_FILES}"
      if [[ -n ''${CLAUDE_PASSWORD_STORE-} ]]; then
        set -- "--password-store=$CLAUDE_PASSWORD_STORE" "$@"
      fi
      exec ${app}/bin/claude-desktop "$@"
    '';

    extraInstallCommands = ''
      mkdir -p "$out/share"
      ln -s ${app}/share/{applications,icons} "$out/share/"
    '';

    meta = {
      description = "Claude Desktop for Linux";
      homepage = "https://claude.ai/download";
      license = lib.licenses.unfree;
      sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
      platforms = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      mainProgram = pname;
    };
  };
in
if updateOnLaunch then
  wrapWithAptUpdates {
    inherit repo src;
    package = desktop;
    displayName = "Claude Desktop";
    sourceArg = "claudeSource";
    # Anthropic publishes a detached signature that gpgv can verify directly.
    detachedSignature = true;
    extractKey = ''
      sed -n '/^-----BEGIN PGP PUBLIC KEY BLOCK-----$/,/^-----END PGP PUBLIC KEY BLOCK-----$/p' \
        | ${gnupg}/bin/gpg --batch --dearmor
    '';
  }
else
  desktop
