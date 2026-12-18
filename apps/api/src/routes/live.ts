import {Router} from 'express';
import {z} from 'zod';
import {database} from '../db.ts';
import {assert,asyncRoute} from '../http.ts';
import {requireAuth,needSpace,actor,workspace,uuid} from '../middleware/auth.ts';
import {createLiveSession,getLiveSession,endLiveSession} from '../services/live.ts';
import {relayConfigured} from '../services/relay.ts';

export const liveRoutes=Router({mergeParams:true});
liveRoutes.use(requireAuth,needSpace());

const createSchema=z.object({
  title:z.string().trim().min(1).max(100),
  description:z.string().max(5000).default(''),
  privacy:z.enum(['public','unlisted','private']).default('public'),
  youtubeAccountId:z.string().uuid().optional(),
  facebookAccountId:z.string().uuid().optional(),
  // TikTok has no API for creating a live; the user pastes the server URL and stream key from TikTok LIVE Studio / Live Center.
  tiktok:z.object({serverUrl:z.string().trim().max(500),streamKey:z.string().trim().min(8).max(1000)}).strict().optional()
}).strict();

liveRoutes.get('/',asyncRoute(async(req,res)=>{
  const {data,error}=await database().from('live_sessions').select('id,title,status,privacy,created_at,started_at,ended_at,error').eq('workspace_id',workspace(req).id).order('created_at',{ascending:false}).limit(20);
  assert(!error,503,'Live sessions unavailable');res.json(data);
}));
liveRoutes.get('/:id',asyncRoute(async(req,res)=>{
  res.json(await getLiveSession({id:uuid.parse(req.params.id),workspaceId:workspace(req).id,role:workspace(req).role}));
}));
liveRoutes.post('/',needSpace('editor'),asyncRoute(async(req,res)=>{
  assert(relayConfigured(),503,'Live streaming is not set up on this server yet (the live relay is not configured).','LIVE_NOT_CONFIGURED');
  res.status(201).json(await createLiveSession({workspaceId:workspace(req).id,userId:actor(req).id,input:createSchema.parse(req.body)}));
}));
liveRoutes.post('/:id/end',needSpace('editor'),asyncRoute(async(req,res)=>{
  res.json(await endLiveSession({id:uuid.parse(req.params.id),workspaceId:workspace(req).id}));
}));
