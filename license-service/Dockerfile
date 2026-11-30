FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs ./

RUN mkdir -p /var/lib/home-photo-vault-license \
    && chown -R node:node /app /var/lib/home-photo-vault-license
USER node

ENV NODE_ENV=production
ENV LICENSE_HOST=0.0.0.0
ENV LICENSE_PORT=8790
ENV LICENSE_DATA_DIR=/var/lib/home-photo-vault-license
VOLUME ["/var/lib/home-photo-vault-license"]
EXPOSE 8790

CMD ["npm", "start"]
