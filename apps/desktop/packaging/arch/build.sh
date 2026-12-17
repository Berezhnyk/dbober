#!/usr/bin/env bash
# Builds the Arch Linux package from a DBober .deb, on Arch Linux, as a user other than root.
#   build.sh <DBober_x.y.z_amd64.deb> <out-dir>
# The out dir gets dbober-bin-x.y.z-1-x86_64.pkg.tar.zst, and the PKGBUILD and .SRCINFO with this
# version and the .deb's checksum filled in: those two are what the AUR package needs.
set -euo pipefail

deb=$(realpath "$1")
out=$(realpath -m "$2")
here=$(dirname "$(realpath "$0")")
name=$(basename "$deb")
version=${name#DBober_}
version=${version%_amd64.deb}
if [[ ! $name =~ ^DBober_[0-9]+\.[0-9]+\.[0-9]+_amd64\.deb$ ]]; then
  echo "Expected a file named DBober_<x.y.z>_amd64.deb, got $name" >&2
  exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$here/PKGBUILD" "$work/"
cp "$deb" "$work/$name"
sum=$(sha256sum "$deb" | cut -d' ' -f1)
sed -i -e "s/^pkgver=.*/pkgver=$version/" -e "s/^sha256sums=.*/sha256sums=('$sum')/" "$work/PKGBUILD"

cd "$work"
makepkg --printsrcinfo > .SRCINFO
makepkg --force --cleanbuild --noconfirm --nodeps
mkdir -p "$out"
cp ./*.pkg.tar.zst PKGBUILD .SRCINFO "$out/"
