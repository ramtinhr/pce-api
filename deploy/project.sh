#!/usr/bin/env bash
project=marketbot-api
legacy_container=marketbot-api
services=('api')
image_vars=('MARKETBOT_API_IMAGE')
dockerfiles=('Dockerfile')
image_suffixes=('')
sidecars=('nginx:1.28-alpine' 'certbot/certbot:v4.1.1')
