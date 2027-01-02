import { authenticatedFetch } from "../client";
import { KnowledgeDocument } from "../types";

export async function getKnowledgeDocument(documentId: string): Promise<KnowledgeDocument> {
  const response = await authenticatedFetch(`/api/v1/knowledge/documents/${documentId}`, {
    method: 'GET'
  });

  return response.json();
}
