FROM mcr.microsoft.com/playwright:v1.61.1-noble
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.mjs render-core.mjs ./
COPY templates ./templates
ENV PORT=8099 BILL_TEMPLATES_DIR=/app/templates
EXPOSE 8099
USER pwuser
CMD ["node", "server.mjs"]
