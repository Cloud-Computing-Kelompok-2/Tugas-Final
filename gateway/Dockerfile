FROM nginx:1.27-alpine

RUN apk add --no-cache openssl \
  && mkdir -p /etc/nginx/certs \
  && openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
     -keyout /etc/nginx/certs/cbt.key -out /etc/nginx/certs/cbt.crt \
     -subj "/CN=cbt.local"

COPY gateway/limits.conf /etc/nginx/conf.d/00-limits.conf
COPY gateway/gateway.conf /etc/nginx/conf.d/default.conf
COPY public /usr/share/nginx/html
