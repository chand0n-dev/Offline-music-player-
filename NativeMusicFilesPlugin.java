package com.pulsedeck.music;

import android.content.Intent;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.database.Cursor;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import com.getcapacitor.*;
import com.getcapacitor.annotation.*;
import java.io.*;
import java.util.*;

@CapacitorPlugin(name = "NativeMusicFiles")
public class NativeMusicFilesPlugin extends Plugin {
  private PluginCall pending;
  private Uri root;
  @PluginMethod public void chooseMusicFolder(PluginCall call) {
    pending=call;
    Intent i=new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
    i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION|Intent.FLAG_GRANT_WRITE_URI_PERMISSION|Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
    startActivityForResult(call,i,"folderPicked");
  }
  @ActivityCallback private void folderPicked(PluginCall call, ActivityResult result) {
    if(result.getResultCode()!=android.app.Activity.RESULT_OK || result.getData()==null){call.reject("Folder selection cancelled");return;}
    Uri u=result.getData().getData();
    getContext().getContentResolver().takePersistableUriPermission(u,Intent.FLAG_GRANT_READ_URI_PERMISSION|Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
    root=u;
    JSObject out=new JSObject(); out.put("treeUri",u.toString()); out.put("name","Selected music folder"); call.resolve(out);
  }
  @PluginMethod public void listAudioFiles(PluginCall call) {
    String tree=call.getString("treeUri");
    if(tree==null){call.reject("Choose a folder first");return;}
    Uri t=Uri.parse(tree), doc=DocumentsContract.buildDocumentUriUsingTree(t,DocumentsContract.getTreeDocumentId(t));
    JSArray arr=new JSArray();
    try { walk(t,doc,arr); JSObject o=new JSObject();o.put("files",arr);call.resolve(o); }
    catch(Exception e){call.reject("Could not scan folder: "+e.getMessage());}
  }
  private void walk(Uri tree,Uri parent,JSArray out)throws Exception {
    Uri children=DocumentsContract.buildChildDocumentsUriUsingTree(tree,DocumentsContract.getDocumentId(parent));
    try(Cursor c=getContext().getContentResolver().query(children,new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,DocumentsContract.Document.COLUMN_DISPLAY_NAME,DocumentsContract.Document.COLUMN_MIME_TYPE,DocumentsContract.Document.COLUMN_SIZE},null,null,null)){
      if(c==null)return;
      while(c.moveToNext()){
        String id=c.getString(0),name=c.getString(1),mime=c.getString(2);
        Uri child=DocumentsContract.buildDocumentUriUsingTree(tree,id);
        if(DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)){walk(tree,child,out);}
        else if((mime!=null&&mime.startsWith("audio/")) || name.matches("(?i).*\\.(mp3|m4a|aac|wav|flac|ogg|opus|wma)$")){
          JSObject f=new JSObject();f.put("uri",child.toString());f.put("name",name);f.put("mimeType",mime==null?"audio/*":mime);f.put("size",c.isNull(3)?0:c.getLong(3));out.put(f);
        }
      }
    }
  }
  @PluginMethod public void moveAudioFile(PluginCall call) {
    String source=call.getString("sourceUri"), destTree=call.getString("destinationTreeUri"), folder=call.getString("folder"), fileName=call.getString("fileName");
    if(source==null||destTree==null||folder==null||fileName==null){call.reject("Missing move parameters");return;}
    try {
      Uri src=Uri.parse(source), tree=Uri.parse(destTree);
      String parentId=DocumentsContract.getTreeDocumentId(tree);
      Uri parent=DocumentsContract.buildDocumentUriUsingTree(tree,parentId);
      for(String segment:folder.split("/")) {
        if(segment.trim().isEmpty())continue;
        Uri found=findChild(tree,parent,segment);
        if(found==null)found=DocumentsContract.createDocument(getContext().getContentResolver(),parent,DocumentsContract.Document.MIME_TYPE_DIR,segment);
        if(found==null)throw new IOException("Cannot create folder "+segment);
        parent=found;
      }
      String mime=getContext().getContentResolver().getType(src);
      if(mime==null)mime="audio/mpeg";
      String safe=fileName.replaceAll("[\\\\/:*?\"<>|]","_");
      String unique=safe; int n=1;
      while(findChild(tree,parent,unique)!=null){int dot=safe.lastIndexOf('.');unique=(dot>0?safe.substring(0,dot):safe)+" ("+(n++)+")"+(dot>0?safe.substring(dot):"");}
      Uri dst=DocumentsContract.createDocument(getContext().getContentResolver(),parent,mime,unique);
      if(dst==null)throw new IOException("Destination could not be created");
      try(InputStream in=getContext().getContentResolver().openInputStream(src);OutputStream out=getContext().getContentResolver().openOutputStream(dst,"w")){
        if(in==null||out==null)throw new IOException("Cannot open source or destination");
        byte[] b=new byte[128*1024];int len;while((len=in.read(b))!=-1)out.write(b,0,len);out.flush();
      }
      // Verify copied destination before deleting original.
      try(InputStream verify=getContext().getContentResolver().openInputStream(dst)){if(verify==null||verify.read()==-1)throw new IOException("Destination verification failed");}
      DocumentsContract.deleteDocument(getContext().getContentResolver(),src);
      JSObject result=new JSObject();result.put("success",true);result.put("destinationUri",dst.toString());result.put("fileName",unique);call.resolve(result);
    }catch(Exception e){call.reject("Move failed; source was retained when possible: "+e.getMessage());}
  }
  private Uri findChild(Uri tree,Uri parent,String name)throws Exception{
    Uri children=DocumentsContract.buildChildDocumentsUriUsingTree(tree,DocumentsContract.getDocumentId(parent));
    try(Cursor c=getContext().getContentResolver().query(children,new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID,DocumentsContract.Document.COLUMN_DISPLAY_NAME},null,null,null)){
      if(c!=null)while(c.moveToNext())if(name.equals(c.getString(1)))return DocumentsContract.buildDocumentUriUsingTree(tree,c.getString(0));
    }return null;
  }
}
