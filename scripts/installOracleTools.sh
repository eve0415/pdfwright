#!/bin/sh
# Installs every tool, library and font the oracle tests and scripts/fetchCorpus.ts run or load, in the Debian image that the devcontainer and the CI oracle job share.
# The image ships some of them already, and they are named here all the same, so that a change of image cannot drop one unnoticed.
# Node, pnpm and Playwright's Chromium are not apt packages and are installed apart from this.
set -eu

sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  qpdf \
  ghostscript \
  mupdf-tools \
  poppler-utils \
  imagemagick \
  libjpeg-turbo-progs \
  liblcms2-utils \
  liblcms2-dev \
  gcc \
  libc6-dev \
  argyll \
  icc-profiles-free \
  python3 \
  libfreetype6 \
  libharfbuzz0b \
  unzip \
  fontconfig \
  fonts-noto-cjk \
  fonts-ipafont-gothic \
  fonts-wqy-zenhei \
  fonts-dejavu-core \
  fonts-liberation \
  fonts-freefont-ttf
