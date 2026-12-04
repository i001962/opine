# Build the Next app, then serve it. Railway sets PORT; 8080 is the fallback.
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

# ponytail: the whole build tree is copied, dev dependencies included; a standalone output if image size ever matters.
FROM node:26-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app ./
EXPOSE 8080
CMD ["npm", "run", "start"]
