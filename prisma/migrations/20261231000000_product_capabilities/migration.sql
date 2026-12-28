-- A DataGateway can declare product search, one game's products and a product
-- fetch (#1572).
ALTER TYPE "data_gateway_capabilities" ADD VALUE 'SearchProducts';
ALTER TYPE "data_gateway_capabilities" ADD VALUE 'FetchProductsForGame';
ALTER TYPE "data_gateway_capabilities" ADD VALUE 'FetchProduct';
