import { FastifyRequest, FastifyReply } from "fastify";
import { getMockScenario, handleError } from "@lucasmcfidelis/events-catalog-common";
import { mapService } from "../services/mapService.js";
import { GetMapImageProps } from "../interfaces/GetMapImageProps.js";

export async function mapHandler(
  request: FastifyRequest<{ Querystring: GetMapImageProps }>,
  reply: FastifyReply
) {  
  const { latitude, longitude, eventPrice } = request.query;

  try {
    const imageData = await mapService.getMapImage({latitude, longitude, eventPrice}, getMockScenario(request, "mapbox"));
    reply.header("Content-Type", "image/png").send(imageData);
  } catch (error) {
    handleError(error, reply);
  }
}
