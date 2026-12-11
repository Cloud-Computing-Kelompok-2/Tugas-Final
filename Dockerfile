# Dockerfile Microservice CBT Portal v2.1
FROM node:20-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY db ./db

ARG SERVICE=auth
ENV SERVICE=${SERVICE}

RUN mkdir -p /shared-state /standby-state /primary-state && chown -R node:node /shared-state /standby-state /primary-state

USER node
EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["sh", "-c", "exec node src/services/$SERVICE/server.js"]
