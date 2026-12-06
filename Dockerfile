# Build the Next app, then serve it. Railway sets PORT; 8080 is the fallback.
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# Next bakes NEXT_PUBLIC_ values into the pages at build time, and a Docker build only sees a Railway variable that is
# declared here. Unset, trading stays off.
ARG NEXT_PUBLIC_TRADING
ENV NEXT_PUBLIC_TRADING=$NEXT_PUBLIC_TRADING
RUN npm run build

# ponytail: the whole build tree is copied, dev dependencies included; a standalone output if image size ever matters.
FROM node:26-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app ./
EXPOSE 8080
CMD ["npm", "run", "start"]
