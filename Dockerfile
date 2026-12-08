FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src/ ./src/
COPY LICENSE LICENSE-APACHE NOTICE ./
ENV NODE_ENV=production
USER node
CMD ["node", "src/index.js"]
